// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {WageEscrow} from "./WageEscrow.sol";

/// @dev Minimal Kleros v2 arbitrator interface (subset of IArbitratorV2).
interface IArbitratorV2 {
    function createDispute(uint256 numberOfChoices, bytes calldata extraData)
        external
        payable
        returns (uint256 disputeID);
    function arbitrationCost(bytes calldata extraData) external view returns (uint256 cost);
}

/// @dev Kleros v2 arbitrable interface (IArbitrableV2).
interface IArbitrableV2 {
    event DisputeRequest(IArbitratorV2 indexed _arbitrator, uint256 indexed _arbitratorDisputeID, uint256 _templateId);
    event Ruling(IArbitratorV2 indexed _arbitrator, uint256 indexed _disputeID, uint256 _ruling);

    function rule(uint256 _disputeID, uint256 _ruling) external;
}

/// @title WageKlerosArbiter
/// @notice Optional arbiter for WageEscrow (set as `WageEscrow.arbiter`), meant for Arbitrum where
///         Kleros v2 KlerosCore lives at 0x991d2df165670b9cac3B022f4B68D65b664222ea.
///
/// Optimistic flow for a disputed escrow job:
///   propose   the operator (Wage) proposes a split; a `proposalWindow` starts
///   execute   anyone, after the window, if nobody escalated: escrow.resolve(proposal)
///   escalate  the job's client or provider sends the case to Kleros, paying arbitrationCost
///             (excess refunded). Allowed before the proposal deadline, or, when no proposal exists,
///             from NO_PROPOSAL_DELAY after the escrow dispute. Blocks execute for good.
///   rule      Kleros rules: 1 = provider wins (10000 bps), 2 = client wins (0), 0 = refused (5000)
///
/// The escalating party pays the arbitration cost and is not reimbursed by this contract.
///
/// Caveat: WageEscrow lets anyone `resolveTimeout` (50/50, no fees) DISPUTE_TIMEOUT (30 days) after the
/// escrow dispute. If Kleros (with appeals) takes longer, the timeout split wins and a later ruling is
/// recorded and emitted but cannot move funds.
contract WageKlerosArbiter is IArbitrableV2 {
    struct Case {
        uint40 deadline; // proposal deadline; 0 = no proposal
        uint16 providerBps; // proposed split
        bool escalated;
        bool done; // executed or ruled
        bytes32 reason; // proposal reason
        uint256 disputeID; // Kleros dispute id once escalated
    }

    uint256 public constant RULING_OPTIONS = 2;
    uint256 public constant NO_PROPOSAL_DELAY = 7 days;
    uint256 public constant MIN_PROPOSAL_WINDOW = 1 hours;
    uint256 public constant MAX_PROPOSAL_WINDOW = 30 days;

    WageEscrow public immutable escrow;
    IArbitratorV2 public immutable arbitrator;

    address public owner;
    address public pendingOwner;
    address public operator;
    uint256 public proposalWindow = 3 days;
    bytes public arbitratorExtraData;
    uint256 public templateId;

    mapping(uint256 jobId => Case) public cases;
    /// @notice Kleros dispute id -> escrow job id (0 = unknown; escrow job ids start at 1).
    mapping(uint256 disputeID => uint256 jobId) public jobIdOfDispute;

    uint256 private _lock = 1;

    event Proposed(uint256 indexed jobId, uint16 providerBps, bytes32 reason, uint40 deadline);
    event Executed(uint256 indexed jobId, uint16 providerBps);
    event Escalated(uint256 indexed jobId, uint256 indexed disputeID, address indexed by, uint256 cost);
    event Ruled(uint256 indexed jobId, uint256 indexed disputeID, uint256 ruling, uint16 providerBps, bool applied);
    event OperatorSet(address indexed operator);
    event ProposalWindowSet(uint256 window);
    event ArbitratorExtraDataSet(bytes extraData);
    event TemplateIdSet(uint256 templateId);
    event OwnershipTransferStarted(address indexed from, address indexed to);
    event OwnershipTransferred(address indexed from, address indexed to);

    error NotOwner();
    error NotPendingOwner();
    error NotOperator();
    error NotParty();
    error NotArbitrator();
    error NotDisputed();
    error AlreadyProposed();
    error NoProposal();
    error AlreadyEscalated();
    error AlreadyDone();
    error TooEarly();
    error TooLate();
    error BadBps();
    error BadWindow();
    error InsufficientFee(uint256 required);
    error UnknownDispute();
    error InvalidRuling();
    error RefundFailed();
    error ZeroAddress();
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

    constructor(
        WageEscrow escrow_,
        IArbitratorV2 arbitrator_,
        bytes memory extraData_,
        uint256 templateId_,
        address operator_,
        address owner_
    ) {
        if (
            address(escrow_) == address(0) || address(arbitrator_) == address(0) || operator_ == address(0)
                || owner_ == address(0)
        ) revert ZeroAddress();
        escrow = escrow_;
        arbitrator = arbitrator_;
        arbitratorExtraData = extraData_;
        templateId = templateId_;
        operator = operator_;
        owner = owner_;
        emit OwnershipTransferred(address(0), owner_);
        emit OperatorSet(operator_);
        emit ProposalWindowSet(3 days);
        emit ArbitratorExtraDataSet(extraData_);
        emit TemplateIdSet(templateId_);
    }

    // ---------------------------------------------------------------- optimistic path

    /// @notice Operator proposes how to split a disputed escrow job (one proposal per job).
    function propose(uint256 jobId, uint16 providerBps, bytes32 reason) external nonReentrant {
        if (msg.sender != operator) revert NotOperator();
        if (providerBps > 10_000) revert BadBps();
        if (!escrow.isDisputed(jobId)) revert NotDisputed();
        Case storage c = cases[jobId];
        if (c.escalated) revert AlreadyEscalated();
        if (c.deadline != 0) revert AlreadyProposed();
        uint40 deadline = uint40(block.timestamp + proposalWindow);
        c.deadline = deadline;
        c.providerBps = providerBps;
        c.reason = reason;
        emit Proposed(jobId, providerBps, reason, deadline);
    }

    /// @notice Anyone, once the proposal window has passed without escalation: resolve the escrow job.
    function execute(uint256 jobId) external nonReentrant {
        Case storage c = cases[jobId];
        if (c.deadline == 0) revert NoProposal();
        if (c.escalated) revert AlreadyEscalated();
        if (c.done) revert AlreadyDone();
        if (block.timestamp < c.deadline) revert TooEarly();
        c.done = true;
        emit Executed(jobId, c.providerBps);
        escrow.resolve(jobId, c.providerBps, c.reason);
    }

    // ---------------------------------------------------------------- Kleros path

    /// @notice The job's client or provider sends the dispute to Kleros. Send at least
    ///         `arbitrationCost()`; any excess is refunded to the caller.
    function escalate(uint256 jobId) external payable nonReentrant returns (uint256 disputeID) {
        WageEscrow.Job memory job = escrow.getJob(jobId);
        if (msg.sender != job.client && msg.sender != job.provider) revert NotParty();
        if (!escrow.isDisputed(jobId)) revert NotDisputed();
        Case storage c = cases[jobId];
        if (c.escalated) revert AlreadyEscalated();
        if (c.deadline != 0) {
            if (block.timestamp >= c.deadline) revert TooLate();
        } else if (block.timestamp < uint256(escrow.termsOf(jobId).disputedAt) + NO_PROPOSAL_DELAY) {
            revert TooEarly();
        }

        bytes memory extraData = arbitratorExtraData;
        uint256 cost = arbitrator.arbitrationCost(extraData);
        if (msg.value < cost) revert InsufficientFee(cost);
        c.escalated = true;

        disputeID = arbitrator.createDispute{value: cost}(RULING_OPTIONS, extraData);
        c.disputeID = disputeID;
        jobIdOfDispute[disputeID] = jobId;
        emit DisputeRequest(arbitrator, disputeID, templateId);
        emit Escalated(jobId, disputeID, msg.sender, cost);

        uint256 excess = msg.value - cost;
        if (excess > 0) {
            (bool ok,) = msg.sender.call{value: excess}("");
            if (!ok) revert RefundFailed();
        }
    }

    /// @notice Kleros callback. 1 = provider wins, 2 = client wins, 0 = refused to rule (50/50).
    function rule(uint256 disputeID, uint256 ruling) external override nonReentrant {
        if (msg.sender != address(arbitrator)) revert NotArbitrator();
        uint256 jobId = jobIdOfDispute[disputeID];
        if (jobId == 0) revert UnknownDispute();
        if (ruling > RULING_OPTIONS) revert InvalidRuling();
        Case storage c = cases[jobId];
        if (c.done) revert AlreadyDone();
        c.done = true;

        uint16 bps = ruling == 1 ? 10_000 : ruling == 2 ? 0 : 5_000;
        bytes32 reason = ruling == 1 ? bytes32("kleros:provider") : ruling == 2 ? bytes32("kleros:client") : bytes32("kleros:refused");
        // If the escrow dispute already ended (resolveTimeout), the ruling is only recorded.
        bool applied = escrow.isDisputed(jobId);
        emit Ruling(arbitrator, disputeID, ruling);
        emit Ruled(jobId, disputeID, ruling, bps, applied);
        if (applied) escrow.resolve(jobId, bps, reason);
    }

    // ---------------------------------------------------------------- views

    function arbitrationCost() external view returns (uint256) {
        return arbitrator.arbitrationCost(arbitratorExtraData);
    }

    // ---------------------------------------------------------------- admin

    function setOperator(address operator_) external onlyOwner {
        if (operator_ == address(0)) revert ZeroAddress();
        operator = operator_;
        emit OperatorSet(operator_);
    }

    /// @notice Applies to proposals made afterwards.
    function setProposalWindow(uint256 window) external onlyOwner {
        if (window < MIN_PROPOSAL_WINDOW || window > MAX_PROPOSAL_WINDOW) revert BadWindow();
        proposalWindow = window;
        emit ProposalWindowSet(window);
    }

    function setArbitratorExtraData(bytes calldata extraData) external onlyOwner {
        arbitratorExtraData = extraData;
        emit ArbitratorExtraDataSet(extraData);
    }

    function setTemplateId(uint256 templateId_) external onlyOwner {
        templateId = templateId_;
        emit TemplateIdSet(templateId_);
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
}
