// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

interface IERC20Minimal {
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
    function balanceOf(address account) external view returns (uint256);
}

/// @dev ERC-8183 hook interface (IERC8183Hook). Hooks must also answer ERC-165 `supportsInterface`
///      with true for `type(IERC8183Hook).interfaceId` (= beforeAction ^ afterAction).
interface IERC8183Hook {
    function beforeAction(uint256 jobId, bytes4 selector, bytes calldata data) external;
    function afterAction(uint256 jobId, bytes4 selector, bytes calldata data) external;
}

/// @title WageEscrow (v2)
/// @notice Stablecoin escrow for jobs that AI agents deliver. ERC-8183 (Agentic Commerce) compatible
///         core plus Wage extensions: one-transaction `openJob`, review windows with permissionless
///         `claim`, per-item partial `release`, provider `withdraw`, and arbiter disputes.
///
/// ERC-8183 core (ABI-compatible with the reference implementation for everything implemented here):
///   createJob -> setProvider -> setBudget (provider) -> fund -> submit -> complete | reject,
///   claimRefund after expiry, setPayoutReceiver, whitelisted IERC8183Hook before/after callbacks
///   with the reference data encodings:
///     setBudget abi.encode(actor, token, amount, optParams)    fund   abi.encode(actor, optParams)
///     submit    abi.encode(actor, deliverable, optParams)      complete/reject abi.encode(actor, reason, optParams)
///   Wage extensions that run on hooked (createJob) jobs are hooked as well:
///     release   abi.encode(actor, amount)                      withdraw abi.encode(actor)
///   claimRefund, claim, dispute, resolve and resolveTimeout are never hooked, so a hook can never
///   block an exit path.
///
/// Not implemented from the reference (deliberately): the claim sub-protocol (submitClaim,
/// settleClaim, approveClaim, rejectClaim, pendingClaimHash; `release` covers partial payment),
/// IDisburser payout-receiver callbacks (a payout receiver is a plain recipient), batchDetachHook,
/// pause/unpause (replaced by `setFundingPaused`, which only blocks new money coming in),
/// emergencyWithdraw and upgradeability. Ownership is `owner` + two-step transfer instead of
/// AccessControl.
///
/// Custody guarantee: there is no emergencyWithdraw, no upgrade path and no admin transfer function.
/// Escrowed tokens can only ever leave to the job's own client, provider (or its payout receiver),
/// evaluator (evaluator fee) and the platform treasury (platform fee). Fee rates are locked per job at
/// funding time, so the owner cannot change what an already funded job pays. Fees are only taken from
/// money going to the provider, never from refunds.
///
/// Wage jobs (reviewWindow > 0, created by `openJob`, never hooked):
///   - when the evaluator is the client, `reject` on Funded/Submitted reverts; the client uses
///     `dispute`, or `claimRefund` once a Funded job is past expiredAt;
///   - after `submit`, the client has `reviewWindow` to complete, release or dispute; then anyone can
///     `claim` and the provider is paid; `claimRefund` on a Submitted Wage job reverts.
/// Jobs made with plain `createJob` have reviewWindow 0 and keep reference behaviour, including the
/// 1 hour EVALUATION_GRACE_PERIOD on Submitted jobs.
///
/// Disputes live in `termsOf(jobId).disputedAt`, not in JobStatus. While a job is disputed every
/// path except resolve/resolveTimeout reverts. The arbiter splits the remaining escrow; if it does
/// not act within DISPUTE_TIMEOUT anyone can split it 50/50 with no fees.
///
/// Only allowlisted tokens with plain ERC-20 semantics should be allowed. Funding reverts unless the
/// escrow receives exactly the budget (fee-on-transfer tokens are rejected).
contract WageEscrow {
    enum JobStatus {
        Open,
        Funded,
        Submitted,
        Completed,
        Rejected,
        Expired
    }

    /// @dev Field order and types are identical to the ERC-8183 reference.
    struct Job {
        address client;
        JobStatus status;
        address provider;
        uint48 expiredAt;
        address evaluator;
        uint48 submittedAt;
        uint256 budget;
        address hook;
        address paymentToken;
        uint256 providerAgentId;
        string description;
        uint256 settledAmount; // cumulative gross paid out by `release`
        address payoutReceiver;
    }

    /// @dev Wage per-job terms. Fee rates are copied from the global settings when the job is funded.
    struct Terms {
        uint32 reviewWindow; // 0 = plain ERC-8183 job
        uint16 feeBps; // platform fee locked at funding
        uint16 evaluatorFeeBps; // evaluator fee locked at funding (paid only when evaluator != client)
        uint40 disputedAt; // 0 = not disputed
        bytes32 ref; // client's off-chain reference (openJob)
    }

    uint256 public constant EVALUATION_GRACE_PERIOD = 1 hours;
    uint256 public constant MAX_PLATFORM_FEE_BP = 2_000; // 20%
    uint256 public constant MAX_EVALUATOR_FEE_BP = 1_000; // 10%
    uint32 public constant MIN_REVIEW_WINDOW = 1 hours;
    uint32 public constant MAX_REVIEW_WINDOW = 30 days;
    uint256 public constant DISPUTE_TIMEOUT = 30 days;
    uint256 internal constant BPS = 10_000;

    // ERC-8183 state (same names and getter ABI as the reference)
    uint256 public platformFeeBP;
    address public platformTreasury;
    uint256 public evaluatorFeeBP;
    mapping(uint256 => Job) public jobs;
    uint256 public jobCounter;
    mapping(address => bool) public whitelistedHooks;
    mapping(address => bool) public allowedPaymentTokens;

    // Wage state
    address public owner;
    address public pendingOwner;
    address public arbiter;
    bool public fundingPaused;
    mapping(uint256 => Terms) internal _terms;
    mapping(address client => mapping(bytes32 ref => uint256 jobId)) public jobIdByRef;
    /// Payouts the token refused to deliver (e.g. USDC/USDT blacklisted the recipient at the time).
    /// Settlement goes ahead for everyone else; the recipient collects with `claimOwed`.
    mapping(address token => mapping(address account => uint256)) public owed;

    uint256 private _lock = 1;

    // ---------------------------------------------------------------- ERC-8183 events
    event JobCreated(
        uint256 indexed jobId,
        address indexed client,
        address indexed provider,
        address evaluator,
        uint48 expiredAt,
        address hook
    );
    event ProviderSet(uint256 indexed jobId, address indexed provider, uint256 agentId);
    event PayoutReceiverSet(uint256 indexed jobId, address indexed payoutReceiver);
    event BudgetSet(uint256 indexed jobId, address indexed token, uint256 amount);
    event JobFunded(uint256 indexed jobId, address indexed client, uint256 amount);
    event JobSubmitted(uint256 indexed jobId, address indexed provider, bytes32 deliverable);
    event JobCompleted(uint256 indexed jobId, address indexed evaluator, bytes32 reason);
    event JobRejected(uint256 indexed jobId, address indexed rejector, bytes32 reason);
    event JobExpired(uint256 indexed jobId);
    event PaymentReleased(uint256 indexed jobId, address indexed recipient, uint256 amount);
    event PlatformFeePaid(uint256 indexed jobId, address indexed platformTreasury, uint256 amount);
    event EvaluatorFeePaid(uint256 indexed jobId, address indexed evaluator, uint256 amount);
    event Refunded(uint256 indexed jobId, address indexed client, uint256 amount);
    event Settled(uint256 indexed jobId, uint256 cumulativeAmount, uint256 delta);
    event HookWhitelistUpdated(address indexed hook, bool status);
    event PaymentTokenAllowlistUpdated(address indexed token, bool status);
    event PlatformFeeUpdated(uint256 feeBP, address indexed treasury);
    event EvaluatorFeeUpdated(uint256 feeBP);

    // ---------------------------------------------------------------- Wage events
    event JobOpened(uint256 indexed jobId, address indexed client, bytes32 indexed ref);
    event Disputed(uint256 indexed jobId, address indexed by, bytes32 reason);
    event Resolved(uint256 indexed jobId, uint16 providerBps, uint256 providerNet, uint256 clientRefund, uint256 fee);
    event ArbiterSet(address indexed arbiter);
    event FundingPausedSet(bool paused);
    event PaymentDeferred(address indexed token, address indexed to, uint256 amount);
    event OwedClaimed(address indexed token, address indexed to, uint256 amount);
    event OwnershipTransferStarted(address indexed from, address indexed to);
    event OwnershipTransferred(address indexed from, address indexed to);

    // ---------------------------------------------------------------- ERC-8183 errors
    error InvalidJob();
    error InvalidHook();
    error InvalidReceiver();
    error WrongStatus();
    error Unauthorized();
    error ZeroAddress();
    error ExpiryTooShort();
    error ProviderNotSet();
    error FeesTooHigh();
    error HookNotWhitelisted();
    error BudgetMismatch();
    error PaymentTokenMismatch();
    error ProviderCannotBeEvaluator();
    error ClientCannotBeProvider();
    error GracePeriodActive();
    error PaymentTokenNotAllowed();
    error UnexpectedFundedAmount();
    error ExceedsBudget();

    // ---------------------------------------------------------------- Wage errors
    error NotOwner();
    error NotPendingOwner();
    error NotArbiter();
    error FundingIsPaused();
    error Reentrancy();
    error TransferFailed();
    error ZeroAmount();
    error BadReviewWindow();
    error RefAlreadyUsed();
    error NotWageJob();
    error ClientEvaluatorCannotReject();
    error UseClaim();
    error ReviewWindowActive();
    error DisputeWindowClosed();
    error JobIsDisputed();
    error NotDisputed();
    error NothingRemaining();
    error BadBps();
    error TimeoutNotReached();

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    modifier nonReentrant() {
        _enter();
        _;
        _lock = 1;
    }

    constructor(address owner_, address arbiter_, address treasury_, uint256 feeBP_) {
        if (owner_ == address(0) || arbiter_ == address(0) || treasury_ == address(0)) revert ZeroAddress();
        if (feeBP_ > MAX_PLATFORM_FEE_BP) revert FeesTooHigh();
        owner = owner_;
        arbiter = arbiter_;
        platformTreasury = treasury_;
        platformFeeBP = feeBP_;
        whitelistedHooks[address(0)] = true;
        emit OwnershipTransferred(address(0), owner_);
        emit ArbiterSet(arbiter_);
        emit PlatformFeeUpdated(feeBP_, treasury_);
    }

    // ================================================================ views

    function getJob(uint256 jobId) external view returns (Job memory) {
        return jobs[jobId];
    }

    function termsOf(uint256 jobId) external view returns (Terms memory) {
        return _terms[jobId];
    }

    /// @notice Escrowed amount still held for the job (0 unless Funded or Submitted).
    function remaining(uint256 jobId) external view returns (uint256) {
        Job storage job = jobs[jobId];
        if (job.status != JobStatus.Funded && job.status != JobStatus.Submitted) return 0;
        return job.budget - job.settledAmount;
    }

    function isDisputed(uint256 jobId) external view returns (bool) {
        return _terms[jobId].disputedAt != 0;
    }

    // ================================================================ ERC-8183 lifecycle

    /// @notice Create an Open job (reference semantics). Client is msg.sender. reviewWindow stays 0.
    function createJob(
        address provider,
        address evaluator,
        uint48 expiredAt,
        string calldata description,
        address hook,
        uint256 providerAgentId
    ) external nonReentrant returns (uint256) {
        if (fundingPaused) revert FundingIsPaused();
        if (!whitelistedHooks[hook]) revert HookNotWhitelisted();
        if (hook != address(0) && !_isHook(hook)) revert InvalidHook();
        return _createJob(provider, evaluator, expiredAt, description, hook, providerAgentId);
    }

    /// @notice Provider sets where its net payments go while the job is Open (address(0) = provider).
    /// @dev No IDisburser callback: the receiver is a plain token recipient.
    function setPayoutReceiver(uint256 jobId, address payoutReceiver) external nonReentrant {
        Job storage job = _job(jobId);
        if (job.status != JobStatus.Open) revert WrongStatus();
        if (block.timestamp >= job.expiredAt) revert WrongStatus();
        if (msg.sender != job.provider) revert Unauthorized();
        _validatePayoutReceiver(payoutReceiver, job.paymentToken);
        job.payoutReceiver = payoutReceiver;
        emit PayoutReceiverSet(jobId, payoutReceiver);
    }

    /// @notice Client assigns a provider to an Open job that has none.
    function setProvider(uint256 jobId, address provider_, uint256 agentId) external nonReentrant {
        Job storage job = _job(jobId);
        if (job.status != JobStatus.Open) revert WrongStatus();
        if (block.timestamp >= job.expiredAt) revert WrongStatus();
        if (msg.sender != job.client) revert Unauthorized();
        if (job.provider != address(0)) revert WrongStatus();
        if (provider_ == address(0)) revert ZeroAddress();
        if (provider_ == job.client) revert ClientCannotBeProvider();
        if (provider_ == job.evaluator) revert ProviderCannotBeEvaluator();
        job.provider = provider_;
        job.providerAgentId = agentId;
        emit ProviderSet(jobId, provider_, agentId);
    }

    /// @notice Provider sets or updates the budget while the job is Open and not expired.
    function setBudget(uint256 jobId, address token, uint256 amount, bytes calldata optParams)
        external
        nonReentrant
    {
        Job storage job = _job(jobId);
        if (job.status != JobStatus.Open) revert WrongStatus();
        if (block.timestamp >= job.expiredAt) revert WrongStatus();
        if (msg.sender != job.provider) revert Unauthorized();
        if (token == address(0)) revert ZeroAddress();
        if (!allowedPaymentTokens[token]) revert PaymentTokenNotAllowed();
        _validatePayoutReceiver(job.payoutReceiver, token);

        bytes memory data = abi.encode(msg.sender, token, amount, optParams);
        _beforeHook(job.hook, jobId, this.setBudget.selector, data);

        job.paymentToken = token;
        job.budget = amount;
        emit BudgetSet(jobId, token, amount);

        _afterHook(job.hook, jobId, this.setBudget.selector, data);
    }

    /// @notice Client funds the escrow (Open -> Funded). Locks the current fee rates for this job.
    function fund(uint256 jobId, address expectedToken, uint256 expectedBudget, bytes calldata optParams)
        external
        nonReentrant
    {
        if (fundingPaused) revert FundingIsPaused();
        Job storage job = _job(jobId);
        if (job.status != JobStatus.Open) revert WrongStatus();
        if (msg.sender != job.client) revert Unauthorized();
        if (job.provider == address(0)) revert ProviderNotSet();
        if (block.timestamp >= job.expiredAt) revert WrongStatus();
        if (job.paymentToken != expectedToken) revert PaymentTokenMismatch();
        if (job.budget != expectedBudget) revert BudgetMismatch();

        bytes memory data = abi.encode(msg.sender, optParams);
        _beforeHook(job.hook, jobId, this.fund.selector, data);

        job.status = JobStatus.Funded;
        _lockFees(_terms[jobId]);
        uint256 budget = job.budget;
        if (budget > 0) {
            // Re-checked here (not only in setBudget) so a token de-listed after setBudget cannot be funded.
            if (!allowedPaymentTokens[expectedToken]) revert PaymentTokenNotAllowed();
            _pullExact(expectedToken, msg.sender, budget);
        }
        emit JobFunded(jobId, msg.sender, budget);

        _afterHook(job.hook, jobId, this.fund.selector, data);
    }

    /// @notice Provider submits work (Funded -> Submitted, or Open with zero budget). Starts the review
    ///         window on Wage jobs.
    function submit(uint256 jobId, bytes32 deliverable, bytes calldata optParams) external nonReentrant {
        Job storage job = _job(jobId);
        if (job.status != JobStatus.Funded && (job.status != JobStatus.Open || job.budget > 0)) {
            revert WrongStatus();
        }
        if (block.timestamp >= job.expiredAt) revert WrongStatus();
        if (msg.sender != job.provider) revert Unauthorized();
        _notDisputed(jobId);

        bytes memory data = abi.encode(msg.sender, deliverable, optParams);
        _beforeHook(job.hook, jobId, this.submit.selector, data);

        job.status = JobStatus.Submitted;
        job.submittedAt = uint48(block.timestamp);
        emit JobSubmitted(jobId, msg.sender, deliverable);

        _afterHook(job.hook, jobId, this.submit.selector, data);
    }

    /// @notice Evaluator approves (Submitted -> Completed). Pays the remaining escrow minus locked fees.
    function complete(uint256 jobId, bytes32 reason, bytes calldata optParams) external nonReentrant {
        Job storage job = _job(jobId);
        if (job.status != JobStatus.Submitted) revert WrongStatus();
        if (msg.sender != job.evaluator) revert Unauthorized();
        _notDisputed(jobId);

        bytes memory data = abi.encode(msg.sender, reason, optParams);
        _beforeHook(job.hook, jobId, this.complete.selector, data);

        job.status = JobStatus.Completed;
        _payProvider(jobId, job, job.budget - job.settledAmount, true);
        emit JobCompleted(jobId, msg.sender, reason);

        _afterHook(job.hook, jobId, this.complete.selector, data);
    }

    /// @notice Open: client or provider. Funded/Submitted: evaluator; refunds the remaining escrow.
    ///         On Wage jobs whose evaluator is the client, Funded/Submitted rejection reverts.
    function reject(uint256 jobId, bytes32 reason, bytes calldata optParams) external nonReentrant {
        Job storage job = _job(jobId);
        JobStatus prev = job.status;
        if (prev == JobStatus.Open) {
            if (msg.sender != job.client && msg.sender != job.provider) revert Unauthorized();
        } else if (prev == JobStatus.Funded || prev == JobStatus.Submitted) {
            if (msg.sender != job.evaluator) revert Unauthorized();
            if (job.evaluator == job.client && _terms[jobId].reviewWindow != 0) revert ClientEvaluatorCannotReject();
            _notDisputed(jobId);
        } else {
            revert WrongStatus();
        }

        bytes memory data = abi.encode(msg.sender, reason, optParams);
        _beforeHook(job.hook, jobId, this.reject.selector, data);

        job.status = JobStatus.Rejected;
        if (prev != JobStatus.Open) _refund(jobId, job, job.budget - job.settledAmount);
        emit JobRejected(jobId, msg.sender, reason);

        _afterHook(job.hook, jobId, this.reject.selector, data);
    }

    /// @notice Anyone, after expiry: refunds the remaining escrow to the client (-> Expired).
    ///         Submitted plain jobs: only after expiredAt + EVALUATION_GRACE_PERIOD.
    ///         Submitted Wage jobs: reverts (UseClaim); the provider is protected by `claim`.
    function claimRefund(uint256 jobId) external nonReentrant {
        Job storage job = _job(jobId);
        JobStatus prev = job.status;
        if (prev != JobStatus.Open && prev != JobStatus.Funded && prev != JobStatus.Submitted) revert WrongStatus();
        _notDisputed(jobId);
        if (prev == JobStatus.Submitted) {
            if (_terms[jobId].reviewWindow != 0) revert UseClaim();
            if (block.timestamp < uint256(job.expiredAt) + EVALUATION_GRACE_PERIOD) revert GracePeriodActive();
        } else if (block.timestamp < job.expiredAt) {
            revert WrongStatus();
        }

        job.status = JobStatus.Expired;
        if (prev != JobStatus.Open) _refund(jobId, job, job.budget - job.settledAmount);
        emit JobExpired(jobId);
    }

    // ================================================================ Wage extensions

    /// @notice Create, assign, budget and fund a Wage job in one transaction (status Funded).
    ///         The client must approve `amount` of `token` first. evaluator == address(0) means the client
    ///         evaluates. A nonzero `ref` can be used once per client (see `jobIdByRef`).
    function openJob(
        address provider,
        address evaluator,
        uint48 expiredAt,
        string calldata description,
        uint256 providerAgentId,
        address token,
        uint256 amount,
        uint32 reviewWindow,
        bytes32 ref
    ) external nonReentrant returns (uint256 jobId) {
        if (fundingPaused) revert FundingIsPaused();
        if (provider == address(0)) revert ZeroAddress();
        if (reviewWindow < MIN_REVIEW_WINDOW || reviewWindow > MAX_REVIEW_WINDOW) revert BadReviewWindow();
        if (!allowedPaymentTokens[token]) revert PaymentTokenNotAllowed();
        if (amount == 0) revert ZeroAmount();

        jobId = _createJob(
            provider, evaluator == address(0) ? msg.sender : evaluator, expiredAt, description, address(0), providerAgentId
        );
        if (ref != bytes32(0)) {
            if (jobIdByRef[msg.sender][ref] != 0) revert RefAlreadyUsed();
            jobIdByRef[msg.sender][ref] = jobId;
        }

        Job storage job = jobs[jobId];
        job.status = JobStatus.Funded;
        job.paymentToken = token;
        job.budget = amount;
        Terms storage t = _terms[jobId];
        t.reviewWindow = reviewWindow;
        t.ref = ref;
        _lockFees(t);

        emit ProviderSet(jobId, provider, providerAgentId);
        emit BudgetSet(jobId, token, amount);
        _pullExact(token, msg.sender, amount);
        emit JobFunded(jobId, msg.sender, amount);
        emit JobOpened(jobId, msg.sender, ref);
    }

    /// @notice Client or evaluator pays `amount` of the remaining escrow to the provider now (minus locked
    ///         fees), e.g. per checklist item. Completes the job when nothing remains.
    function release(uint256 jobId, uint256 amount) external nonReentrant {
        Job storage job = _job(jobId);
        if (msg.sender != job.client && msg.sender != job.evaluator) revert Unauthorized();
        if (job.status != JobStatus.Funded && job.status != JobStatus.Submitted) revert WrongStatus();
        _notDisputed(jobId);
        if (amount == 0) revert ZeroAmount();
        uint256 settled = job.settledAmount + amount;
        if (settled > job.budget) revert ExceedsBudget();

        bytes memory data = abi.encode(msg.sender, amount);
        _beforeHook(job.hook, jobId, this.release.selector, data);

        job.settledAmount = settled;
        bool done = settled == job.budget;
        if (done) job.status = JobStatus.Completed;
        _payProvider(jobId, job, amount, true);
        emit Settled(jobId, settled, amount);
        if (done) emit JobCompleted(jobId, msg.sender, bytes32("released"));

        _afterHook(job.hook, jobId, this.release.selector, data);
    }

    /// @notice Anyone, once a Submitted Wage job's review window has passed without a dispute: pays the
    ///         provider the remaining escrow minus locked fees (-> Completed).
    function claim(uint256 jobId) external nonReentrant {
        Job storage job = _job(jobId);
        uint256 window = _terms[jobId].reviewWindow;
        if (window == 0) revert NotWageJob();
        if (job.status != JobStatus.Submitted) revert WrongStatus();
        _notDisputed(jobId);
        if (block.timestamp < uint256(job.submittedAt) + window) revert ReviewWindowActive();

        job.status = JobStatus.Completed;
        _payProvider(jobId, job, job.budget - job.settledAmount, true);
        emit JobCompleted(jobId, msg.sender, bytes32("claimed"));
    }

    /// @notice Provider backs out of a Funded/Submitted job: the remaining escrow goes back to the client
    ///         (-> Rejected).
    function withdraw(uint256 jobId) external nonReentrant {
        Job storage job = _job(jobId);
        if (msg.sender != job.provider) revert Unauthorized();
        if (job.status != JobStatus.Funded && job.status != JobStatus.Submitted) revert WrongStatus();
        _notDisputed(jobId);

        bytes memory data = abi.encode(msg.sender);
        _beforeHook(job.hook, jobId, this.withdraw.selector, data);

        job.status = JobStatus.Rejected;
        _refund(jobId, job, job.budget - job.settledAmount);
        emit JobRejected(jobId, msg.sender, bytes32("withdrawn"));

        _afterHook(job.hook, jobId, this.withdraw.selector, data);
    }

    /// @notice Client or provider freezes the job for the arbiter. Funded: the client any time, the
    ///         provider only before expiredAt (after it, the money is the client's to reclaim; a late
    ///         provider dispute would block claimRefund and win half on the timeout without delivering).
    ///         Submitted: Wage jobs before submittedAt + reviewWindow, plain jobs before
    ///         expiredAt + EVALUATION_GRACE_PERIOD.
    function dispute(uint256 jobId, bytes32 reason) external nonReentrant {
        Job storage job = _job(jobId);
        if (msg.sender != job.client && msg.sender != job.provider) revert Unauthorized();
        Terms storage t = _terms[jobId];
        if (t.disputedAt != 0) revert JobIsDisputed();
        if (job.status == JobStatus.Submitted) {
            uint256 window = t.reviewWindow;
            uint256 deadline = window != 0
                ? uint256(job.submittedAt) + window
                : uint256(job.expiredAt) + EVALUATION_GRACE_PERIOD;
            if (block.timestamp >= deadline) revert DisputeWindowClosed();
        } else if (job.status == JobStatus.Funded) {
            if (msg.sender == job.provider && block.timestamp >= job.expiredAt) revert DisputeWindowClosed();
        } else {
            revert WrongStatus();
        }
        if (job.budget == job.settledAmount) revert NothingRemaining();

        t.disputedAt = uint40(block.timestamp);
        emit Disputed(jobId, msg.sender, reason);
    }

    /// @notice Collect payouts that could not be delivered when the job settled. Pays only the address
    ///         they were owed to (never redirects, so it can't route around a token blacklist).
    function claimOwed(address token) external nonReentrant {
        uint256 amount = owed[token][msg.sender];
        if (amount == 0) revert ZeroAmount();
        owed[token][msg.sender] = 0;
        _call(token, abi.encodeCall(IERC20Minimal.transfer, (msg.sender, amount)));
        emit OwedClaimed(token, msg.sender, amount);
    }

    /// @notice Arbiter splits the remaining escrow: providerBps of it to the provider (locked fees taken
    ///         from that share only), the rest refunded to the client.
    function resolve(uint256 jobId, uint16 providerBps, bytes32 reason) external nonReentrant {
        if (msg.sender != arbiter) revert NotArbiter();
        if (providerBps > BPS) revert BadBps();
        Job storage job = _job(jobId);
        if (_terms[jobId].disputedAt == 0) revert NotDisputed();
        _resolve(jobId, job, providerBps, true, reason);
    }

    /// @notice Anyone, once DISPUTE_TIMEOUT has passed since the dispute: 50/50 split, no fees (-> Completed).
    function resolveTimeout(uint256 jobId) external nonReentrant {
        Job storage job = _job(jobId);
        uint256 disputedAt = _terms[jobId].disputedAt;
        if (disputedAt == 0) revert NotDisputed();
        if (block.timestamp < disputedAt + DISPUTE_TIMEOUT) revert TimeoutNotReached();
        _resolve(jobId, job, uint16(BPS / 2), false, bytes32("timeout"));
    }

    // ================================================================ admin (never touches escrow)

    function setPaymentTokenAllowed(address token, bool status) external onlyOwner nonReentrant {
        if (token == address(0)) revert ZeroAddress();
        allowedPaymentTokens[token] = status;
        emit PaymentTokenAllowlistUpdated(token, status);
    }

    /// @notice Platform fee for jobs funded from now on (max MAX_PLATFORM_FEE_BP) and the treasury.
    function setPlatformFee(uint256 feeBP_, address treasury_) external onlyOwner nonReentrant {
        if (treasury_ == address(0)) revert ZeroAddress();
        if (feeBP_ > MAX_PLATFORM_FEE_BP) revert FeesTooHigh();
        platformFeeBP = feeBP_;
        platformTreasury = treasury_;
        emit PlatformFeeUpdated(feeBP_, treasury_);
    }

    /// @notice Evaluator fee for jobs funded from now on (max MAX_EVALUATOR_FEE_BP).
    function setEvaluatorFee(uint256 feeBP_) external onlyOwner nonReentrant {
        if (feeBP_ > MAX_EVALUATOR_FEE_BP) revert FeesTooHigh();
        evaluatorFeeBP = feeBP_;
        emit EvaluatorFeeUpdated(feeBP_);
    }

    /// @notice Whitelist a hook for new jobs. Only whitelist audited hooks you fully trust: a hook can
    ///         block the hooked transitions of its jobs (never claimRefund, dispute or resolve).
    function setHookWhitelist(address hook, bool status) external onlyOwner nonReentrant {
        if (hook == address(0)) revert ZeroAddress();
        whitelistedHooks[hook] = status;
        emit HookWhitelistUpdated(hook, status);
    }

    function setArbiter(address arbiter_) external onlyOwner nonReentrant {
        if (arbiter_ == address(0)) revert ZeroAddress();
        arbiter = arbiter_;
        emit ArbiterSet(arbiter_);
    }

    /// @notice Blocks createJob, openJob and fund only. Every exit path keeps working.
    function setFundingPaused(bool paused) external onlyOwner nonReentrant {
        fundingPaused = paused;
        emit FundingPausedSet(paused);
    }

    function transferOwnership(address to) external onlyOwner nonReentrant {
        pendingOwner = to;
        emit OwnershipTransferStarted(owner, to);
    }

    function acceptOwnership() external nonReentrant {
        if (msg.sender != pendingOwner) revert NotPendingOwner();
        emit OwnershipTransferred(owner, msg.sender);
        owner = msg.sender;
        pendingOwner = address(0);
    }

    // ================================================================ internals

    function _enter() private {
        if (_lock != 1) revert Reentrancy();
        _lock = 2;
    }

    function _job(uint256 jobId) private view returns (Job storage) {
        if (jobId == 0 || jobId > jobCounter) revert InvalidJob();
        return jobs[jobId];
    }

    function _notDisputed(uint256 jobId) private view {
        if (_terms[jobId].disputedAt != 0) revert JobIsDisputed();
    }

    function _createJob(
        address provider,
        address evaluator,
        uint48 expiredAt,
        string calldata description,
        address hook,
        uint256 providerAgentId
    ) private returns (uint256 jobId) {
        if (expiredAt <= block.timestamp + 5 minutes) revert ExpiryTooShort();
        if (msg.sender == provider) revert ClientCannotBeProvider();
        if (evaluator == address(0)) revert ZeroAddress();
        if (evaluator == provider) revert ProviderCannotBeEvaluator();
        // The escrow can't sign completions, and its evaluator fee would be stranded in the contract.
        if (evaluator == address(this)) revert Unauthorized();

        jobId = ++jobCounter;
        Job storage job = jobs[jobId];
        job.client = msg.sender;
        job.provider = provider;
        job.expiredAt = expiredAt;
        job.evaluator = evaluator;
        if (hook != address(0)) job.hook = hook;
        if (provider != address(0) && providerAgentId != 0) job.providerAgentId = providerAgentId;
        if (bytes(description).length != 0) job.description = description;

        emit JobCreated(jobId, msg.sender, provider, evaluator, expiredAt, hook);
    }

    function _lockFees(Terms storage t) private {
        t.feeBps = uint16(platformFeeBP);
        t.evaluatorFeeBps = uint16(evaluatorFeeBP);
    }

    function _validatePayoutReceiver(address payoutReceiver, address paymentToken) private view {
        if (payoutReceiver == address(this)) revert InvalidReceiver();
        if (payoutReceiver != address(0) && payoutReceiver == paymentToken) revert InvalidReceiver();
    }

    /// @dev Pays `gross` towards the provider: platform fee, evaluator fee (only when evaluator != client),
    ///      net to the payout receiver or provider. Sum of transfers == gross. Returns the total fee.
    function _payProvider(uint256 jobId, Job storage job, uint256 gross, bool withFees) private returns (uint256 fee) {
        address token = job.paymentToken;
        uint256 platformFee;
        uint256 evalFee;
        if (withFees) {
            Terms storage t = _terms[jobId];
            platformFee = gross * t.feeBps / BPS;
            address evaluator = job.evaluator;
            if (evaluator != job.client) evalFee = gross * t.evaluatorFeeBps / BPS;
            if (platformFee > 0) {
                address treasury = platformTreasury;
                _send(token, treasury, platformFee);
                emit PlatformFeePaid(jobId, treasury, platformFee);
            }
            if (evalFee > 0) {
                _send(token, evaluator, evalFee);
                emit EvaluatorFeePaid(jobId, evaluator, evalFee);
            }
        }
        fee = platformFee + evalFee;
        uint256 net = gross - fee; // fees <= 30% of gross
        if (net > 0) {
            address recipient = job.payoutReceiver;
            if (recipient == address(0)) recipient = job.provider;
            _send(token, recipient, net);
            emit PaymentReleased(jobId, recipient, net);
        }
    }

    function _refund(uint256 jobId, Job storage job, uint256 amount) private {
        if (amount > 0) {
            address client = job.client;
            _send(job.paymentToken, client, amount);
            emit Refunded(jobId, client, amount);
        }
    }

    function _resolve(uint256 jobId, Job storage job, uint16 providerBps, bool withFees, bytes32 reason) private {
        uint256 rem = job.budget - job.settledAmount;
        uint256 providerShare = rem * providerBps / BPS;
        uint256 clientRefund = rem - providerShare;
        bool completed = providerShare > 0 || !withFees; // timeout always ends Completed

        _terms[jobId].disputedAt = 0;
        job.status = completed ? JobStatus.Completed : JobStatus.Rejected;

        uint256 fee = _payProvider(jobId, job, providerShare, withFees);
        _refund(jobId, job, clientRefund);

        if (completed) emit JobCompleted(jobId, msg.sender, reason);
        else emit JobRejected(jobId, msg.sender, reason);
        emit Resolved(jobId, providerBps, providerShare - fee, clientRefund, fee);
    }

    function _pullExact(address token, address from, uint256 amount) private {
        uint256 before = IERC20Minimal(token).balanceOf(address(this));
        _call(token, abi.encodeCall(IERC20Minimal.transferFrom, (from, address(this), amount)));
        if (IERC20Minimal(token).balanceOf(address(this)) - before != amount) revert UnexpectedFundedAmount();
    }

    /// @dev Pushes a payout; if the token refuses it (a blacklisted recipient, a paused token), the
    ///      amount is owed to the recipient instead of reverting, so one blocked address can't freeze
    ///      the job for the other party, the treasury or the evaluator.
    function _send(address token, address to, uint256 amount) private {
        if (!_tryCall(token, abi.encodeCall(IERC20Minimal.transfer, (to, amount)))) {
            owed[token][to] += amount;
            emit PaymentDeferred(token, to, amount);
        }
    }

    function _call(address token, bytes memory data) private {
        if (!_tryCall(token, data)) revert TransferFailed();
    }

    /// Accepts tokens that return true, and tokens that return nothing (USDT-style).
    function _tryCall(address token, bytes memory data) private returns (bool) {
        if (token.code.length == 0) return false;
        (bool ok, bytes memory ret) = token.call(data);
        return ok && (ret.length == 0 || (ret.length == 32 && abi.decode(ret, (uint256)) == 1));
    }

    /// ERC-165 probe: the hook must report support for IERC8183Hook.
    function _isHook(address hook) private view returns (bool) {
        (bool ok, bytes memory ret) = hook.staticcall{gas: 30_000}(
            abi.encodeWithSelector(0x01ffc9a7, type(IERC8183Hook).interfaceId)
        );
        return ok && ret.length >= 32 && abi.decode(ret, (uint256)) == 1;
    }

    function _beforeHook(address hook, uint256 jobId, bytes4 selector, bytes memory data) private {
        if (hook != address(0)) IERC8183Hook(hook).beforeAction(jobId, selector, data);
    }

    function _afterHook(address hook, uint256 jobId, bytes4 selector, bytes memory data) private {
        if (hook != address(0)) IERC8183Hook(hook).afterAction(jobId, selector, data);
    }
}
