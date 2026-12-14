// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

interface IERC20Minimal {
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
    function balanceOf(address account) external view returns (uint256);
}

/// @title WageEscrow
/// @notice Holds a buyer's stablecoins for one job until the work is approved.
///
/// Lifecycle of one job:
///   fund        buyer locks `amount` of an allowed token for a named agent
///   markDelivered agent says the work is delivered; the review window starts
///   release     buyer approves; agent gets amount minus the platform fee
///   claim       anyone, once the review window has passed without a dispute
///   reclaim     buyer, if the agent never marked delivery before `deliverBy`
///   cancel      agent backs out; buyer is refunded in full
///   dispute     buyer or agent freezes the job for the arbiter
///   resolve     arbiter splits the funds (fee only on the agent's share)
///   resolveTimeout anyone, if the arbiter has not acted within DISPUTE_TIMEOUT: 50/50, no fee
///
/// The owner and arbiter can never move escrowed funds anywhere except to the job's own
/// buyer and agent (and the fee to the treasury). The owner can only change settings that
/// apply to jobs funded afterwards, and pause new funding.
///
/// Jobs are keyed by keccak256(buyer, id), so nobody can front-run a buyer's funding
/// transaction to occupy their job id.
///
/// Rebasing tokens such as Sperax USDs treat contracts as non-rebasing by default, so the
/// escrowed balance stays fixed. Fee-on-transfer tokens are handled by recording the amount
/// actually received.
contract WageEscrow {
    enum Status {
        None,
        Funded,
        Delivered,
        Disputed,
        Released,
        Refunded,
        Resolved
    }

    struct Job {
        // slot 0
        address buyer;
        uint40 deliverBy;
        uint40 deliveredAt;
        Status status;
        // slot 1
        address agent;
        uint32 reviewWindow;
        uint16 feeBps;
        uint40 disputedAt;
        // slot 2
        address token;
        // slot 3
        uint256 amount;
    }

    uint16 public constant MAX_FEE_BPS = 2_000; // 20%
    uint32 public constant MIN_REVIEW_WINDOW = 1 hours;
    uint32 public constant MAX_REVIEW_WINDOW = 30 days;
    uint40 public constant DISPUTE_TIMEOUT = 30 days;
    uint16 internal constant BPS = 10_000;

    address public owner;
    address public pendingOwner;
    address public arbiter;
    address public treasury;
    uint16 public feeBps;
    bool public fundingPaused;

    mapping(address token => bool) public tokenAllowed;
    mapping(bytes32 key => Job) internal _jobs;

    uint256 private _lock = 1;

    event Funded(
        bytes32 indexed key,
        bytes32 indexed id,
        address indexed buyer,
        address agent,
        address token,
        uint256 amount,
        uint16 feeBps,
        uint40 deliverBy,
        uint32 reviewWindow
    );
    event Delivered(bytes32 indexed key, uint40 at);
    event Released(bytes32 indexed key, uint256 toAgent, uint256 fee);
    event Refunded(bytes32 indexed key, uint256 amount);
    event Disputed(bytes32 indexed key, address indexed by);
    event Resolved(bytes32 indexed key, uint256 toAgent, uint256 toBuyer, uint256 fee);

    event TokenAllowed(address indexed token, bool allowed);
    event FeeBpsSet(uint16 feeBps);
    event TreasurySet(address treasury);
    event ArbiterSet(address arbiter);
    event FundingPausedSet(bool paused);
    event OwnershipTransferStarted(address indexed from, address indexed to);
    event OwnershipTransferred(address indexed from, address indexed to);

    error NotOwner();
    error NotPendingOwner();
    error NotArbiter();
    error NotBuyer();
    error NotAgent();
    error NotParty();
    error BadStatus(Status status);
    error JobExists();
    error TokenNotAllowed();
    error BadAgent();
    error ZeroAmount();
    error BadDeadline();
    error BadReviewWindow();
    error FeeTooHigh();
    error ZeroAddress();
    error FundingPaused();
    error TooEarly();
    error TooLate();
    error BadBps();
    error TransferFailed();
    error Reentrancy();

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    modifier nonReentrant() {
        if (_lock != 1) revert Reentrancy();
        _lock = 2;
        _;
        _lock = 1;
    }

    constructor(address owner_, address arbiter_, address treasury_, uint16 feeBps_) {
        if (owner_ == address(0) || arbiter_ == address(0) || treasury_ == address(0)) revert ZeroAddress();
        if (feeBps_ > MAX_FEE_BPS) revert FeeTooHigh();
        owner = owner_;
        arbiter = arbiter_;
        treasury = treasury_;
        feeBps = feeBps_;
        emit OwnershipTransferred(address(0), owner_);
        emit ArbiterSet(arbiter_);
        emit TreasurySet(treasury_);
        emit FeeBpsSet(feeBps_);
    }

    // ---------------------------------------------------------------- views

    function keyOf(address buyer, bytes32 id) public pure returns (bytes32) {
        return keccak256(abi.encode(buyer, id));
    }

    function getJob(bytes32 key) external view returns (Job memory) {
        return _jobs[key];
    }

    // ---------------------------------------------------------------- buyer

    /// @notice Lock `amount` of `token` for `agent`. The buyer must approve this contract first.
    function fund(bytes32 id, address agent, address token, uint256 amount, uint40 deliverBy, uint32 reviewWindow)
        external
        nonReentrant
        returns (bytes32 key)
    {
        if (fundingPaused) revert FundingPaused();
        if (!tokenAllowed[token]) revert TokenNotAllowed();
        if (agent == address(0) || agent == msg.sender) revert BadAgent();
        if (amount == 0) revert ZeroAmount();
        if (deliverBy <= block.timestamp) revert BadDeadline();
        if (reviewWindow < MIN_REVIEW_WINDOW || reviewWindow > MAX_REVIEW_WINDOW) revert BadReviewWindow();

        key = keyOf(msg.sender, id);
        Job storage j = _jobs[key];
        if (j.status != Status.None) revert JobExists();

        uint256 before = IERC20Minimal(token).balanceOf(address(this));
        _pull(token, msg.sender, amount);
        uint256 received = IERC20Minimal(token).balanceOf(address(this)) - before;
        if (received == 0) revert ZeroAmount();

        j.buyer = msg.sender;
        j.deliverBy = deliverBy;
        j.status = Status.Funded;
        j.agent = agent;
        j.reviewWindow = reviewWindow;
        j.feeBps = feeBps;
        j.token = token;
        j.amount = received;

        emit Funded(key, id, msg.sender, agent, token, received, feeBps, deliverBy, reviewWindow);
    }

    /// @notice Approve the work and pay the agent.
    function release(bytes32 key) external nonReentrant {
        Job storage j = _jobs[key];
        if (msg.sender != j.buyer) revert NotBuyer();
        if (j.status != Status.Funded && j.status != Status.Delivered) revert BadStatus(j.status);
        _payAgent(key, j);
    }

    /// @notice Take the money back when the agent never marked delivery before the deadline.
    function reclaim(bytes32 key) external nonReentrant {
        Job storage j = _jobs[key];
        if (msg.sender != j.buyer) revert NotBuyer();
        if (j.status != Status.Funded) revert BadStatus(j.status);
        if (block.timestamp <= j.deliverBy) revert TooEarly();
        _refundBuyer(key, j);
    }

    // ---------------------------------------------------------------- agent

    /// @notice Mark the work delivered. Starts the review window, after which anyone can `claim`.
    function markDelivered(bytes32 key) external {
        Job storage j = _jobs[key];
        if (msg.sender != j.agent) revert NotAgent();
        if (j.status != Status.Funded) revert BadStatus(j.status);
        if (block.timestamp > j.deliverBy) revert TooLate();
        j.status = Status.Delivered;
        j.deliveredAt = uint40(block.timestamp);
        emit Delivered(key, uint40(block.timestamp));
    }

    /// @notice Back out of the job. The buyer gets everything back.
    function cancel(bytes32 key) external nonReentrant {
        Job storage j = _jobs[key];
        if (msg.sender != j.agent) revert NotAgent();
        if (j.status != Status.Funded && j.status != Status.Delivered) revert BadStatus(j.status);
        _refundBuyer(key, j);
    }

    /// @notice Pay the agent once the review window has passed with no dispute. Callable by anyone.
    function claim(bytes32 key) external nonReentrant {
        Job storage j = _jobs[key];
        if (j.status != Status.Delivered) revert BadStatus(j.status);
        if (block.timestamp < uint256(j.deliveredAt) + j.reviewWindow) revert TooEarly();
        _payAgent(key, j);
    }

    // ---------------------------------------------------------------- disputes

    /// @notice Freeze the job for the arbiter. After delivery, only within the review window.
    function dispute(bytes32 key) external {
        Job storage j = _jobs[key];
        if (msg.sender != j.buyer && msg.sender != j.agent) revert NotParty();
        if (j.status == Status.Delivered) {
            if (block.timestamp >= uint256(j.deliveredAt) + j.reviewWindow) revert TooLate();
        } else if (j.status != Status.Funded) {
            revert BadStatus(j.status);
        }
        j.status = Status.Disputed;
        j.disputedAt = uint40(block.timestamp);
        emit Disputed(key, msg.sender);
    }

    /// @notice Arbiter decides: `agentBps` of the escrow to the agent (fee taken from that share), rest to the buyer.
    function resolve(bytes32 key, uint16 agentBps) external nonReentrant {
        if (msg.sender != arbiter) revert NotArbiter();
        if (agentBps > BPS) revert BadBps();
        Job storage j = _jobs[key];
        if (j.status != Status.Disputed) revert BadStatus(j.status);
        _split(key, j, agentBps, j.feeBps);
    }

    /// @notice If the arbiter has not acted within DISPUTE_TIMEOUT, split 50/50 with no fee.
    function resolveTimeout(bytes32 key) external nonReentrant {
        Job storage j = _jobs[key];
        if (j.status != Status.Disputed) revert BadStatus(j.status);
        if (block.timestamp < uint256(j.disputedAt) + DISPUTE_TIMEOUT) revert TooEarly();
        _split(key, j, BPS / 2, 0);
    }

    // ---------------------------------------------------------------- admin (never touches escrow)

    function setTokenAllowed(address token, bool allowed) external onlyOwner {
        if (token == address(0)) revert ZeroAddress();
        tokenAllowed[token] = allowed;
        emit TokenAllowed(token, allowed);
    }

    function setFeeBps(uint16 feeBps_) external onlyOwner {
        if (feeBps_ > MAX_FEE_BPS) revert FeeTooHigh();
        feeBps = feeBps_;
        emit FeeBpsSet(feeBps_);
    }

    function setTreasury(address treasury_) external onlyOwner {
        if (treasury_ == address(0)) revert ZeroAddress();
        treasury = treasury_;
        emit TreasurySet(treasury_);
    }

    function setArbiter(address arbiter_) external onlyOwner {
        if (arbiter_ == address(0)) revert ZeroAddress();
        arbiter = arbiter_;
        emit ArbiterSet(arbiter_);
    }

    function setFundingPaused(bool paused) external onlyOwner {
        fundingPaused = paused;
        emit FundingPausedSet(paused);
    }

    function transferOwnership(address to) external onlyOwner {
        pendingOwner = to;
        emit OwnershipTransferStarted(owner, to);
    }

    function acceptOwnership() external {
        if (msg.sender != pendingOwner) revert NotPendingOwner();
        emit OwnershipTransferred(owner, msg.sender);
        owner = msg.sender;
        pendingOwner = address(0);
    }

    // ---------------------------------------------------------------- internals

    function _payAgent(bytes32 key, Job storage j) private {
        uint256 amount = j.amount;
        uint256 fee = amount * j.feeBps / BPS;
        j.status = Status.Released;
        _send(j.token, j.agent, amount - fee);
        if (fee > 0) _send(j.token, treasury, fee);
        emit Released(key, amount - fee, fee);
    }

    function _refundBuyer(bytes32 key, Job storage j) private {
        uint256 amount = j.amount;
        j.status = Status.Refunded;
        _send(j.token, j.buyer, amount);
        emit Refunded(key, amount);
    }

    function _split(bytes32 key, Job storage j, uint256 agentBps, uint256 fee_) private {
        uint256 amount = j.amount;
        uint256 agentShare = amount * agentBps / BPS;
        uint256 fee = agentShare * fee_ / BPS;
        uint256 toBuyer = amount - agentShare;
        j.status = Status.Resolved;
        if (agentShare - fee > 0) _send(j.token, j.agent, agentShare - fee);
        if (fee > 0) _send(j.token, treasury, fee);
        if (toBuyer > 0) _send(j.token, j.buyer, toBuyer);
        emit Resolved(key, agentShare - fee, toBuyer, fee);
    }

    function _send(address token, address to, uint256 amount) private {
        _call(token, abi.encodeCall(IERC20Minimal.transfer, (to, amount)));
    }

    function _pull(address token, address from, uint256 amount) private {
        _call(token, abi.encodeCall(IERC20Minimal.transferFrom, (from, address(this), amount)));
    }

    /// Accepts tokens that return true, and tokens that return nothing (USDT-style).
    function _call(address token, bytes memory data) private {
        if (token.code.length == 0) revert TransferFailed();
        (bool ok, bytes memory ret) = token.call(data);
        if (!ok || (ret.length != 0 && (ret.length != 32 || abi.decode(ret, (uint256)) != 1))) {
            revert TransferFailed();
        }
    }
}
