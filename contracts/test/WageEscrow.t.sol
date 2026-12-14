// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {Test, Vm} from "forge-std/Test.sol";
import {WageEscrow} from "../src/WageEscrow.sol";
import {
    MockToken, NoReturnToken, FalseToken, BlacklistToken, MockHook, RevertingHook, ReentrantHook, NotAHook
} from "./Mocks.sol";

contract WageEscrowBase is Test {
    WageEscrow esc;
    MockToken usdc;
    address owner = makeAddr("owner");
    address arbiter = makeAddr("arbiter");
    address treasury = makeAddr("treasury");
    address client = makeAddr("client");
    address provider = makeAddr("provider");
    address evaluator = makeAddr("evaluator");
    address stranger = makeAddr("stranger");
    uint256 constant AMT = 100e6; // 100 USDC
    uint32 constant WINDOW = 3 days;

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
    event JobOpened(uint256 indexed jobId, address indexed client, bytes32 indexed ref);
    event Disputed(uint256 indexed jobId, address indexed by, bytes32 reason);
    event Resolved(uint256 indexed jobId, uint16 providerBps, uint256 providerNet, uint256 clientRefund, uint256 fee);

    function setUp() public virtual {
        vm.warp(1_800_000_000);
        esc = new WageEscrow(owner, arbiter, treasury, 500); // 5%
        usdc = new MockToken("USDC", 6, 0);
        vm.prank(owner);
        esc.setPaymentTokenAllowed(address(usdc), true);
        usdc.mint(client, 1_000_000e6);
        vm.prank(client);
        usdc.approve(address(esc), type(uint256).max);
    }

    function _expiry() internal view returns (uint48) {
        return uint48(block.timestamp + 7 days);
    }

    function _open(address eval) internal returns (uint256) {
        return _openRef(eval, bytes32(0));
    }

    function _openRef(address eval, bytes32 ref) internal returns (uint256) {
        vm.prank(client);
        return esc.openJob(provider, eval, _expiry(), "build a landing page", 42, address(usdc), AMT, WINDOW, ref);
    }

    function _submit(uint256 id) internal {
        vm.prank(provider);
        esc.submit(id, keccak256("deliverable"), "");
    }

    /// Standard ERC-8183 flow up to Funded.
    function _create8183(address hook) internal returns (uint256 id) {
        vm.prank(client);
        id = esc.createJob(address(0), evaluator, _expiry(), "8183 job", hook, 0);
        vm.prank(client);
        esc.setProvider(id, provider, 7);
        vm.prank(provider);
        esc.setBudget(id, address(usdc), AMT, "");
        vm.prank(client);
        esc.fund(id, address(usdc), AMT, "");
    }

    function _status(uint256 id) internal view returns (WageEscrow.JobStatus) {
        return esc.getJob(id).status;
    }

    function _dispute(uint256 id) internal {
        vm.prank(client);
        esc.dispute(id, "bad work");
    }
}

contract WageEscrowTest is WageEscrowBase {
    // ============================================================ openJob

    function test_openJob_happyPath() public {
        uint48 exp = _expiry();
        bytes32 ref = keccak256("order-1");
        vm.expectEmit(address(esc));
        emit JobCreated(1, client, provider, client, exp, address(0));
        vm.expectEmit(address(esc));
        emit ProviderSet(1, provider, 42);
        vm.expectEmit(address(esc));
        emit BudgetSet(1, address(usdc), AMT);
        vm.expectEmit(address(esc));
        emit JobFunded(1, client, AMT);
        vm.expectEmit(address(esc));
        emit JobOpened(1, client, ref);
        vm.prank(client);
        uint256 id = esc.openJob(provider, address(0), exp, "build a landing page", 42, address(usdc), AMT, WINDOW, ref);

        assertEq(id, 1);
        assertEq(esc.jobCounter(), 1);
        WageEscrow.Job memory j = esc.getJob(id);
        assertEq(j.client, client);
        assertEq(uint8(j.status), uint8(WageEscrow.JobStatus.Funded));
        assertEq(j.provider, provider);
        assertEq(j.expiredAt, exp);
        assertEq(j.evaluator, client);
        assertEq(j.submittedAt, 0);
        assertEq(j.budget, AMT);
        assertEq(j.hook, address(0));
        assertEq(j.paymentToken, address(usdc));
        assertEq(j.providerAgentId, 42);
        assertEq(j.description, "build a landing page");
        assertEq(j.settledAmount, 0);
        assertEq(j.payoutReceiver, address(0));

        WageEscrow.Terms memory t = esc.termsOf(id);
        assertEq(t.reviewWindow, WINDOW);
        assertEq(t.feeBps, 500);
        assertEq(t.evaluatorFeeBps, 0);
        assertEq(t.disputedAt, 0);
        assertEq(t.ref, ref);

        assertEq(esc.jobIdByRef(client, ref), 1);
        assertEq(esc.remaining(id), AMT);
        assertFalse(esc.isDisputed(id));
        assertEq(usdc.balanceOf(address(esc)), AMT);

        _checkJobsGetter(id);
    }

    /// public `jobs` getter returns the reference tuple
    function _checkJobsGetter(uint256 id) internal view {
        (bool ok, bytes memory ret) = address(esc).staticcall(abi.encodeCall(esc.jobs, (id)));
        assertTrue(ok);
        assertEq(abi.decode(ret, (address)), client);
        // flattened tuple (no leading struct offset), 13 head words, description is the 11th
        assertGt(ret.length, 13 * 32);
    }

    function test_openJob_explicitEvaluator() public {
        uint256 id = _open(evaluator);
        assertEq(esc.getJob(id).evaluator, evaluator);
    }

    function test_openJob_validation() public {
        uint48 exp = _expiry();
        vm.startPrank(client);
        vm.expectRevert(WageEscrow.BadReviewWindow.selector);
        esc.openJob(provider, address(0), exp, "", 0, address(usdc), AMT, 1 hours - 1, 0);
        vm.expectRevert(WageEscrow.BadReviewWindow.selector);
        esc.openJob(provider, address(0), exp, "", 0, address(usdc), AMT, 30 days + 1, 0);
        vm.expectRevert(WageEscrow.PaymentTokenNotAllowed.selector);
        esc.openJob(provider, address(0), exp, "", 0, address(0xdead), AMT, WINDOW, 0);
        vm.expectRevert(WageEscrow.ZeroAmount.selector);
        esc.openJob(provider, address(0), exp, "", 0, address(usdc), 0, WINDOW, 0);
        vm.expectRevert(WageEscrow.ZeroAddress.selector);
        esc.openJob(address(0), address(0), exp, "", 0, address(usdc), AMT, WINDOW, 0);
        vm.expectRevert(WageEscrow.ClientCannotBeProvider.selector);
        esc.openJob(client, evaluator, exp, "", 0, address(usdc), AMT, WINDOW, 0);
        vm.expectRevert(WageEscrow.ProviderCannotBeEvaluator.selector);
        esc.openJob(provider, provider, exp, "", 0, address(usdc), AMT, WINDOW, 0);
        vm.expectRevert(WageEscrow.ExpiryTooShort.selector);
        esc.openJob(provider, address(0), uint48(block.timestamp + 5 minutes), "", 0, address(usdc), AMT, WINDOW, 0);
        // boundaries are accepted
        esc.openJob(provider, address(0), exp, "", 0, address(usdc), AMT, 1 hours, 0);
        esc.openJob(provider, address(0), exp, "", 0, address(usdc), AMT, 30 days, 0);
        vm.stopPrank();
    }

    function test_openJob_refReuseReverts() public {
        bytes32 ref = keccak256("order-1");
        _openRef(address(0), ref);
        vm.expectRevert(WageEscrow.RefAlreadyUsed.selector);
        _openRef(address(0), ref);

        // another client may use the same ref
        usdc.mint(stranger, AMT);
        vm.startPrank(stranger);
        usdc.approve(address(esc), AMT);
        uint256 id = esc.openJob(provider, address(0), _expiry(), "", 0, address(usdc), AMT, WINDOW, ref);
        vm.stopPrank();
        assertEq(esc.jobIdByRef(stranger, ref), id);
        assertEq(esc.jobIdByRef(client, ref), 1);

        // zero ref is never recorded
        _open(address(0));
        _open(address(0));
        assertEq(esc.jobIdByRef(client, bytes32(0)), 0);
    }

    // ============================================================ complete / reject

    function test_complete_byClientEvaluator() public {
        vm.prank(owner);
        esc.setEvaluatorFee(1_000); // ignored: evaluator is the client
        uint256 id = _open(address(0));
        _submit(id);
        assertEq(uint8(_status(id)), uint8(WageEscrow.JobStatus.Submitted));
        assertEq(esc.getJob(id).submittedAt, block.timestamp);

        vm.expectEmit(address(esc));
        emit PlatformFeePaid(id, treasury, 5e6);
        vm.expectEmit(address(esc));
        emit PaymentReleased(id, provider, 95e6);
        vm.expectEmit(address(esc));
        emit JobCompleted(id, client, "lgtm");
        vm.prank(client);
        esc.complete(id, "lgtm", "");

        assertEq(usdc.balanceOf(provider), 95e6);
        assertEq(usdc.balanceOf(treasury), 5e6);
        assertEq(usdc.balanceOf(client), 0 + 1_000_000e6 - AMT);
        assertEq(usdc.balanceOf(address(esc)), 0);
        assertEq(uint8(_status(id)), uint8(WageEscrow.JobStatus.Completed));
        assertEq(esc.remaining(id), 0);
    }

    function test_complete_guards() public {
        uint256 id = _open(address(0));
        vm.prank(client);
        vm.expectRevert(WageEscrow.WrongStatus.selector); // Funded, not Submitted
        esc.complete(id, "", "");
        _submit(id);
        vm.prank(provider);
        vm.expectRevert(WageEscrow.Unauthorized.selector);
        esc.complete(id, "", "");
        vm.prank(stranger);
        vm.expectRevert(WageEscrow.Unauthorized.selector);
        esc.complete(id, "", "");
        vm.expectRevert(WageEscrow.InvalidJob.selector);
        esc.complete(0, "", "");
        vm.expectRevert(WageEscrow.InvalidJob.selector);
        esc.complete(99, "", "");
    }

    function test_thirdPartyEvaluator_completePaysEvaluatorFee() public {
        vm.prank(owner);
        esc.setEvaluatorFee(100); // 1%
        uint256 id = _open(evaluator);
        assertEq(esc.termsOf(id).evaluatorFeeBps, 100);
        _submit(id);
        vm.prank(client);
        vm.expectRevert(WageEscrow.Unauthorized.selector);
        esc.complete(id, "", "");

        vm.expectEmit(address(esc));
        emit PlatformFeePaid(id, treasury, 5e6);
        vm.expectEmit(address(esc));
        emit EvaluatorFeePaid(id, evaluator, 1e6);
        vm.expectEmit(address(esc));
        emit PaymentReleased(id, provider, 94e6);
        vm.prank(evaluator);
        esc.complete(id, "ok", "");
        assertEq(usdc.balanceOf(provider), 94e6);
        assertEq(usdc.balanceOf(evaluator), 1e6);
        assertEq(usdc.balanceOf(treasury), 5e6);
    }

    function test_thirdPartyEvaluator_reject() public {
        uint256 id = _open(evaluator);
        _submit(id);
        uint256 before = usdc.balanceOf(client);
        vm.expectEmit(address(esc));
        emit Refunded(id, client, AMT);
        vm.expectEmit(address(esc));
        emit JobRejected(id, evaluator, "spam");
        vm.prank(evaluator);
        esc.reject(id, "spam", "");
        assertEq(usdc.balanceOf(client) - before, AMT);
        assertEq(uint8(_status(id)), uint8(WageEscrow.JobStatus.Rejected));

        // on a Funded job too
        uint256 id2 = _open(evaluator);
        vm.prank(evaluator);
        esc.reject(id2, "", "");
        assertEq(uint8(_status(id2)), uint8(WageEscrow.JobStatus.Rejected));
    }

    function test_clientEvaluator_rejectReverts() public {
        uint256 id = _open(address(0));
        vm.prank(client);
        vm.expectRevert(WageEscrow.ClientEvaluatorCannotReject.selector);
        esc.reject(id, "", "");
        _submit(id);
        vm.prank(client);
        vm.expectRevert(WageEscrow.ClientEvaluatorCannotReject.selector);
        esc.reject(id, "", "");
        vm.prank(provider);
        vm.expectRevert(WageEscrow.Unauthorized.selector);
        esc.reject(id, "", "");
    }

    function test_plainJob_clientEvaluatorCanReject() public {
        // createJob with evaluator == client keeps reference behaviour
        vm.prank(client);
        uint256 id = esc.createJob(provider, client, _expiry(), "", address(0), 0);
        vm.prank(provider);
        esc.setBudget(id, address(usdc), AMT, "");
        vm.prank(client);
        esc.fund(id, address(usdc), AMT, "");
        vm.prank(client);
        esc.reject(id, "", "");
        assertEq(uint8(_status(id)), uint8(WageEscrow.JobStatus.Rejected));
        assertEq(usdc.balanceOf(address(esc)), 0);
    }

    function test_reject_openJob() public {
        vm.prank(client);
        uint256 id = esc.createJob(provider, evaluator, _expiry(), "", address(0), 0);
        vm.prank(stranger);
        vm.expectRevert(WageEscrow.Unauthorized.selector);
        esc.reject(id, "", "");
        vm.expectEmit(address(esc));
        emit JobRejected(id, provider, "nope");
        vm.prank(provider);
        esc.reject(id, "nope", "");
        vm.prank(client);
        vm.expectRevert(WageEscrow.WrongStatus.selector);
        esc.reject(id, "", "");

        vm.prank(client);
        uint256 id2 = esc.createJob(provider, evaluator, _expiry(), "", address(0), 0);
        vm.prank(client);
        esc.reject(id2, "", "");
        assertEq(uint8(_status(id2)), uint8(WageEscrow.JobStatus.Rejected));
    }

    // ============================================================ release

    function test_release_partialThenComplete() public {
        uint256 id = _open(address(0));

        vm.expectEmit(address(esc));
        emit PlatformFeePaid(id, treasury, 0.5e6);
        vm.expectEmit(address(esc));
        emit PaymentReleased(id, provider, 9.5e6);
        vm.expectEmit(address(esc));
        emit Settled(id, 10e6, 10e6);
        vm.prank(client);
        esc.release(id, 10e6);

        vm.expectEmit(address(esc));
        emit Settled(id, 30e6, 20e6);
        vm.prank(client);
        esc.release(id, 20e6);

        assertEq(esc.getJob(id).settledAmount, 30e6);
        assertEq(esc.remaining(id), 70e6);
        assertEq(uint8(_status(id)), uint8(WageEscrow.JobStatus.Funded));

        _submit(id);
        vm.prank(client);
        esc.release(id, 10e6); // allowed while Submitted
        vm.prank(client);
        esc.complete(id, "", "");

        assertEq(usdc.balanceOf(provider), 95e6);
        assertEq(usdc.balanceOf(treasury), 5e6);
        assertEq(usdc.balanceOf(address(esc)), 0);
        assertEq(esc.getJob(id).settledAmount, 40e6); // complete pays the remainder, not via settledAmount
    }

    function test_release_fullAmountCompletes() public {
        uint256 id = _open(address(0));
        vm.prank(client);
        esc.release(id, 40e6);
        vm.expectEmit(address(esc));
        emit Settled(id, AMT, 60e6);
        vm.expectEmit(address(esc));
        emit JobCompleted(id, client, bytes32("released"));
        vm.prank(client);
        esc.release(id, 60e6);
        assertEq(uint8(_status(id)), uint8(WageEscrow.JobStatus.Completed));
        assertEq(usdc.balanceOf(provider), 95e6);
        assertEq(usdc.balanceOf(address(esc)), 0);
        vm.prank(client);
        vm.expectRevert(WageEscrow.WrongStatus.selector);
        esc.release(id, 1);
    }

    function test_release_guards() public {
        uint256 id = _open(evaluator);
        vm.prank(client);
        vm.expectRevert(WageEscrow.ZeroAmount.selector);
        esc.release(id, 0);
        vm.prank(client);
        vm.expectRevert(WageEscrow.ExceedsBudget.selector);
        esc.release(id, AMT + 1);
        vm.prank(provider);
        vm.expectRevert(WageEscrow.Unauthorized.selector);
        esc.release(id, 1);
        vm.prank(stranger);
        vm.expectRevert(WageEscrow.Unauthorized.selector);
        esc.release(id, 1);
        // third-party evaluator can release
        vm.prank(evaluator);
        esc.release(id, 1e6);
        assertEq(esc.getJob(id).settledAmount, 1e6);
        vm.prank(client);
        vm.expectRevert(WageEscrow.ExceedsBudget.selector);
        esc.release(id, AMT);

        // Open job
        vm.prank(client);
        uint256 open = esc.createJob(provider, evaluator, _expiry(), "", address(0), 0);
        vm.prank(client);
        vm.expectRevert(WageEscrow.WrongStatus.selector);
        esc.release(open, 1);
    }

    function test_release_feeLockedPerJob_evaluatorFee() public {
        vm.prank(owner);
        esc.setEvaluatorFee(1_000); // 10%
        uint256 id = _open(evaluator);
        vm.prank(owner);
        esc.setEvaluatorFee(0);
        vm.prank(client);
        esc.release(id, 10e6);
        assertEq(usdc.balanceOf(evaluator), 1e6);
        assertEq(usdc.balanceOf(treasury), 0.5e6);
        assertEq(usdc.balanceOf(provider), 8.5e6);
    }

    // ============================================================ claim

    function test_claim_afterReviewWindow() public {
        uint256 id = _open(address(0));
        _submit(id);
        vm.warp(block.timestamp + WINDOW);
        vm.expectEmit(address(esc));
        emit JobCompleted(id, stranger, bytes32("claimed"));
        vm.prank(stranger);
        esc.claim(id);
        assertEq(usdc.balanceOf(provider), 95e6);
        assertEq(usdc.balanceOf(treasury), 5e6);
        assertEq(uint8(_status(id)), uint8(WageEscrow.JobStatus.Completed));
    }

    function test_claim_beforeWindowReverts() public {
        uint256 id = _open(address(0));
        vm.expectRevert(WageEscrow.WrongStatus.selector); // Funded
        esc.claim(id);
        _submit(id);
        vm.warp(block.timestamp + WINDOW - 1);
        vm.expectRevert(WageEscrow.ReviewWindowActive.selector);
        esc.claim(id);
    }

    function test_claim_plainJobReverts() public {
        uint256 id = _create8183(address(0));
        _submit(id);
        vm.warp(block.timestamp + 30 days);
        vm.expectRevert(WageEscrow.NotWageJob.selector);
        esc.claim(id);
    }

    function test_claim_paysOnlyRemainder() public {
        uint256 id = _open(address(0));
        vm.prank(client);
        esc.release(id, 60e6);
        _submit(id);
        vm.warp(block.timestamp + WINDOW);
        esc.claim(id);
        assertEq(usdc.balanceOf(provider), 95e6);
        assertEq(usdc.balanceOf(address(esc)), 0);
    }

    function test_claim_afterExpiryStillWorks() public {
        uint256 id = _open(address(0));
        vm.warp(esc.getJob(id).expiredAt - 1);
        _submit(id);
        vm.warp(block.timestamp + WINDOW);
        esc.claim(id);
        assertEq(uint8(_status(id)), uint8(WageEscrow.JobStatus.Completed));
    }

    // ============================================================ claimRefund

    function test_claimRefund_wageFundedAfterExpiry() public {
        uint256 id = _open(address(0));
        vm.prank(client);
        esc.release(id, 30e6);
        uint48 exp = esc.getJob(id).expiredAt;
        vm.warp(exp - 1);
        vm.expectRevert(WageEscrow.WrongStatus.selector);
        esc.claimRefund(id);
        vm.warp(exp);
        uint256 before = usdc.balanceOf(client);
        vm.expectEmit(address(esc));
        emit Refunded(id, client, 70e6);
        vm.expectEmit(address(esc));
        emit JobExpired(id);
        vm.prank(stranger);
        esc.claimRefund(id);
        assertEq(usdc.balanceOf(client) - before, 70e6); // only the remainder
        assertEq(uint8(_status(id)), uint8(WageEscrow.JobStatus.Expired));
        assertEq(usdc.balanceOf(address(esc)), 0);
        vm.expectRevert(WageEscrow.WrongStatus.selector);
        esc.claimRefund(id);
    }

    function test_claimRefund_wageSubmittedReverts() public {
        uint256 id = _open(address(0));
        _submit(id);
        vm.warp(uint256(esc.getJob(id).expiredAt) + 365 days);
        vm.expectRevert(WageEscrow.UseClaim.selector);
        esc.claimRefund(id);
    }

    function test_claimRefund_plainSubmittedGracePeriod() public {
        uint256 id = _create8183(address(0));
        _submit(id);
        uint256 exp = esc.getJob(id).expiredAt;
        vm.warp(exp);
        vm.expectRevert(WageEscrow.GracePeriodActive.selector);
        esc.claimRefund(id);
        vm.warp(exp + 1 hours - 1);
        vm.expectRevert(WageEscrow.GracePeriodActive.selector);
        esc.claimRefund(id);
        // evaluator can still finish inside the grace period... or let it lapse
        vm.warp(exp + 1 hours);
        uint256 before = usdc.balanceOf(client);
        esc.claimRefund(id);
        assertEq(usdc.balanceOf(client) - before, AMT);
        assertEq(uint8(_status(id)), uint8(WageEscrow.JobStatus.Expired));
    }

    function test_claimRefund_plainFundedAndOpen() public {
        uint256 id = _create8183(address(0));
        vm.prank(client);
        uint256 open = esc.createJob(provider, evaluator, _expiry(), "", address(0), 0);
        vm.warp(esc.getJob(id).expiredAt);
        esc.claimRefund(id);
        assertEq(usdc.balanceOf(address(esc)), 0);
        vm.recordLogs();
        esc.claimRefund(open);
        assertEq(vm.getRecordedLogs().length, 1); // JobExpired only, no transfer
        assertEq(uint8(_status(open)), uint8(WageEscrow.JobStatus.Expired));
    }

    // ============================================================ withdraw

    function test_withdraw_fundedAndSubmitted() public {
        uint256 id = _open(address(0));
        vm.prank(client);
        esc.release(id, 25e6);
        uint256 before = usdc.balanceOf(client);
        vm.expectEmit(address(esc));
        emit Refunded(id, client, 75e6);
        vm.expectEmit(address(esc));
        emit JobRejected(id, provider, bytes32("withdrawn"));
        vm.prank(provider);
        esc.withdraw(id);
        assertEq(usdc.balanceOf(client) - before, 75e6);
        assertEq(uint8(_status(id)), uint8(WageEscrow.JobStatus.Rejected));

        uint256 id2 = _open(address(0));
        _submit(id2);
        vm.prank(provider);
        esc.withdraw(id2);
        assertEq(uint8(_status(id2)), uint8(WageEscrow.JobStatus.Rejected));
        assertEq(usdc.balanceOf(address(esc)), 0);
    }

    function test_withdraw_guards() public {
        uint256 id = _open(address(0));
        vm.prank(client);
        vm.expectRevert(WageEscrow.Unauthorized.selector);
        esc.withdraw(id);
        vm.prank(provider);
        esc.withdraw(id);
        vm.prank(provider);
        vm.expectRevert(WageEscrow.WrongStatus.selector);
        esc.withdraw(id);
    }

    // ============================================================ disputes

    function test_dispute_fundedBeforeExpiry() public {
        uint256 id = _open(address(0));
        vm.warp(uint256(esc.getJob(id).expiredAt) - 1);
        vm.expectEmit(address(esc));
        emit Disputed(id, provider, "unpaid");
        vm.prank(provider);
        esc.dispute(id, "unpaid");
        assertTrue(esc.isDisputed(id));
        assertEq(esc.termsOf(id).disputedAt, block.timestamp);
    }

    /// A provider who never submitted can't freeze an expired job: it would block claimRefund and
    /// collect half on the dispute timeout. The client still can (it could also just reclaim).
    function test_dispute_fundedAfterExpiry_clientOnly() public {
        uint256 id = _open(address(0));
        vm.warp(block.timestamp + 365 days); // long after expiry
        vm.prank(provider);
        vm.expectRevert(WageEscrow.DisputeWindowClosed.selector);
        esc.dispute(id, "unpaid");
        vm.prank(client);
        esc.dispute(id, "late");
        assertTrue(esc.isDisputed(id));
    }

    function test_openJob_escrowCannotBeEvaluator() public {
        vm.prank(client);
        vm.expectRevert(WageEscrow.Unauthorized.selector);
        esc.openJob(provider, address(esc), _expiry(), "x", 42, address(usdc), AMT, WINDOW, bytes32(0));
    }

    function test_dispute_wageSubmittedWindow() public {
        uint256 id = _open(address(0));
        _submit(id);
        vm.warp(block.timestamp + WINDOW - 1);
        _dispute(id);
        assertTrue(esc.isDisputed(id));

        uint256 id2 = _open(address(0));
        _submit(id2);
        vm.warp(block.timestamp + WINDOW);
        vm.prank(client);
        vm.expectRevert(WageEscrow.DisputeWindowClosed.selector);
        esc.dispute(id2, "");
    }

    function test_dispute_plainSubmittedWindow() public {
        uint256 id = _create8183(address(0));
        _submit(id);
        uint256 exp = esc.getJob(id).expiredAt;
        vm.warp(exp + 1 hours - 1);
        _dispute(id);

        uint256 id2 = _create8183(address(0));
        _submit(id2);
        vm.warp(uint256(esc.getJob(id2).expiredAt) + 1 hours);
        vm.prank(provider);
        vm.expectRevert(WageEscrow.DisputeWindowClosed.selector);
        esc.dispute(id2, "");
    }

    function test_dispute_guards() public {
        uint256 id = _open(evaluator);
        vm.prank(evaluator);
        vm.expectRevert(WageEscrow.Unauthorized.selector);
        esc.dispute(id, "");
        vm.prank(stranger);
        vm.expectRevert(WageEscrow.Unauthorized.selector);
        esc.dispute(id, "");
        _dispute(id);
        vm.prank(provider);
        vm.expectRevert(WageEscrow.JobIsDisputed.selector);
        esc.dispute(id, "");

        // Open job
        vm.prank(client);
        uint256 open = esc.createJob(provider, evaluator, _expiry(), "", address(0), 0);
        vm.prank(client);
        vm.expectRevert(WageEscrow.WrongStatus.selector);
        esc.dispute(open, "");

        // terminal job
        uint256 done = _open(address(0));
        vm.prank(provider);
        esc.withdraw(done);
        vm.prank(client);
        vm.expectRevert(WageEscrow.WrongStatus.selector);
        esc.dispute(done, "");

        // funded with zero budget: nothing to fight over
        vm.prank(client);
        uint256 zero = esc.createJob(provider, evaluator, _expiry(), "", address(0), 0);
        vm.prank(client);
        esc.fund(zero, address(0), 0, "");
        vm.prank(client);
        vm.expectRevert(WageEscrow.NothingRemaining.selector);
        esc.dispute(zero, "");
    }

    function test_disputed_blocksEverything() public {
        uint256 id = _open(evaluator);
        _submit(id);
        _dispute(id);
        vm.warp(block.timestamp + 365 days);

        vm.prank(evaluator);
        vm.expectRevert(WageEscrow.JobIsDisputed.selector);
        esc.complete(id, "", "");
        vm.prank(evaluator);
        vm.expectRevert(WageEscrow.JobIsDisputed.selector);
        esc.reject(id, "", "");
        vm.prank(client);
        vm.expectRevert(WageEscrow.JobIsDisputed.selector);
        esc.release(id, 1);
        vm.expectRevert(WageEscrow.JobIsDisputed.selector);
        esc.claim(id);
        vm.expectRevert(WageEscrow.JobIsDisputed.selector);
        esc.claimRefund(id);
        vm.prank(provider);
        vm.expectRevert(WageEscrow.JobIsDisputed.selector);
        esc.withdraw(id);

        // submit on a disputed Funded job
        uint256 id2 = _open(address(0));
        _dispute(id2);
        vm.prank(provider);
        vm.expectRevert(WageEscrow.JobIsDisputed.selector);
        esc.submit(id2, "", "");
        vm.warp(uint256(esc.getJob(id2).expiredAt) + 1);
        vm.expectRevert(WageEscrow.JobIsDisputed.selector);
        esc.claimRefund(id2);
    }

    function _resolveCase(uint16 bps, uint256 expProvider, uint256 expFee, uint256 expClient, uint8 expStatus) internal {
        uint256 id = _open(address(0));
        _submit(id);
        _dispute(id);
        uint256 c0 = usdc.balanceOf(client);
        uint256 p0 = usdc.balanceOf(provider);
        uint256 t0 = usdc.balanceOf(treasury);
        vm.expectEmit(address(esc));
        emit Resolved(id, bps, expProvider, expClient, expFee);
        vm.prank(arbiter);
        esc.resolve(id, bps, "ruling");
        assertEq(usdc.balanceOf(provider) - p0, expProvider);
        assertEq(usdc.balanceOf(treasury) - t0, expFee);
        assertEq(usdc.balanceOf(client) - c0, expClient);
        assertEq(uint8(_status(id)), expStatus);
        assertFalse(esc.isDisputed(id));
        assertEq(usdc.balanceOf(address(esc)), 0);
    }

    function test_resolve_0() public {
        _resolveCase(0, 0, 0, AMT, uint8(WageEscrow.JobStatus.Rejected));
    }

    function test_resolve_5000() public {
        _resolveCase(5_000, 47.5e6, 2.5e6, 50e6, uint8(WageEscrow.JobStatus.Completed));
    }

    function test_resolve_10000() public {
        _resolveCase(10_000, 95e6, 5e6, 0, uint8(WageEscrow.JobStatus.Completed));
    }

    function test_resolve_arbitrary() public {
        // 33.33% of 100 = 33.33; fee 5% = 1.6665 -> 1.666500 (6 decimals, exact)
        _resolveCase(3_333, 31.6635e6, 1.6665e6, 66.67e6, uint8(WageEscrow.JobStatus.Completed));
    }

    function test_resolve_afterPartialReleaseSplitsRemainder() public {
        vm.prank(owner);
        esc.setEvaluatorFee(1_000);
        uint256 id = _open(evaluator);
        vm.prank(client);
        esc.release(id, 60e6); // provider 51, treasury 3, evaluator 6
        _dispute(id);
        vm.prank(arbiter);
        esc.resolve(id, 5_000, "");
        // remaining 40: provider share 20 -> treasury 1, evaluator 2, provider 17; client 20
        assertEq(usdc.balanceOf(provider), 51e6 + 17e6);
        assertEq(usdc.balanceOf(treasury), 3e6 + 1e6);
        assertEq(usdc.balanceOf(evaluator), 6e6 + 2e6);
        assertEq(usdc.balanceOf(client), 1_000_000e6 - 80e6);
        assertEq(usdc.balanceOf(address(esc)), 0);
    }

    function test_resolve_guards() public {
        uint256 id = _open(address(0));
        vm.prank(arbiter);
        vm.expectRevert(WageEscrow.NotDisputed.selector);
        esc.resolve(id, 0, "");
        _dispute(id);
        vm.prank(owner);
        vm.expectRevert(WageEscrow.NotArbiter.selector);
        esc.resolve(id, 0, "");
        vm.prank(arbiter);
        vm.expectRevert(WageEscrow.BadBps.selector);
        esc.resolve(id, 10_001, "");
        vm.prank(arbiter);
        esc.resolve(id, 10_000, "");
        vm.prank(arbiter);
        vm.expectRevert(WageEscrow.NotDisputed.selector);
        esc.resolve(id, 0, "");
        vm.expectRevert(WageEscrow.InvalidJob.selector);
        vm.prank(arbiter);
        esc.resolve(77, 0, "");
    }

    function test_resolveTimeout() public {
        uint256 id = _open(address(0));
        _dispute(id);
        vm.warp(block.timestamp + 30 days - 1);
        vm.expectRevert(WageEscrow.TimeoutNotReached.selector);
        esc.resolveTimeout(id);
        vm.warp(block.timestamp + 1);
        vm.expectEmit(address(esc));
        emit Resolved(id, 5_000, 50e6, 50e6, 0);
        vm.prank(stranger);
        esc.resolveTimeout(id);
        assertEq(usdc.balanceOf(provider), 50e6);
        assertEq(usdc.balanceOf(treasury), 0);
        assertEq(uint8(_status(id)), uint8(WageEscrow.JobStatus.Completed));
        vm.expectRevert(WageEscrow.NotDisputed.selector);
        esc.resolveTimeout(id);
    }

    function test_resolveTimeout_oddRemainderAndOneWei() public {
        vm.prank(client);
        uint256 id = esc.openJob(provider, address(0), _expiry(), "", 0, address(usdc), 1, WINDOW, 0);
        _dispute(id);
        vm.warp(block.timestamp + 30 days);
        esc.resolveTimeout(id);
        assertEq(usdc.balanceOf(provider), 0);
        assertEq(usdc.balanceOf(address(esc)), 0);
        assertEq(uint8(_status(id)), uint8(WageEscrow.JobStatus.Completed));
    }

    // ============================================================ fees

    function test_feeLockedAtFunding_openJob() public {
        uint256 id = _open(address(0));
        vm.prank(owner);
        esc.setPlatformFee(2_000, treasury);
        _submit(id);
        vm.prank(client);
        esc.complete(id, "", "");
        assertEq(usdc.balanceOf(treasury), 5e6);
        assertEq(esc.termsOf(_open(address(0))).feeBps, 2_000);
    }

    function test_feeLockedAtFunding_createJob() public {
        vm.prank(client);
        uint256 id = esc.createJob(provider, evaluator, _expiry(), "", address(0), 0);
        vm.prank(provider);
        esc.setBudget(id, address(usdc), AMT, "");
        assertEq(esc.termsOf(id).feeBps, 0); // nothing locked before funding
        vm.prank(owner);
        esc.setPlatformFee(1_000, treasury);
        vm.prank(client);
        esc.fund(id, address(usdc), AMT, "");
        assertEq(esc.termsOf(id).feeBps, 1_000);
        vm.prank(owner);
        esc.setPlatformFee(0, treasury);
        _submit(id);
        vm.prank(evaluator);
        esc.complete(id, "", "");
        assertEq(usdc.balanceOf(treasury), 10e6);
        assertEq(usdc.balanceOf(provider), 90e6);
    }

    function test_feesNeverOnRefunds() public {
        uint256 id = _open(evaluator);
        vm.prank(evaluator);
        esc.reject(id, "", "");
        assertEq(usdc.balanceOf(treasury), 0);
        assertEq(usdc.balanceOf(client), 1_000_000e6);
    }

    function test_feeCaps() public {
        vm.startPrank(owner);
        vm.expectRevert(WageEscrow.FeesTooHigh.selector);
        esc.setPlatformFee(2_001, treasury);
        vm.expectRevert(WageEscrow.ZeroAddress.selector);
        esc.setPlatformFee(100, address(0));
        vm.expectRevert(WageEscrow.FeesTooHigh.selector);
        esc.setEvaluatorFee(1_001);
        esc.setPlatformFee(2_000, stranger);
        esc.setEvaluatorFee(1_000);
        vm.stopPrank();
        assertEq(esc.platformFeeBP(), 2_000);
        assertEq(esc.platformTreasury(), stranger);
        assertEq(esc.evaluatorFeeBP(), 1_000);
        vm.expectRevert(WageEscrow.FeesTooHigh.selector);
        new WageEscrow(owner, arbiter, treasury, 2_001);
    }

    function test_maxFeesTogether() public {
        vm.startPrank(owner);
        esc.setPlatformFee(2_000, treasury);
        esc.setEvaluatorFee(1_000);
        vm.stopPrank();
        uint256 id = _open(evaluator);
        _submit(id);
        vm.prank(evaluator);
        esc.complete(id, "", "");
        assertEq(usdc.balanceOf(treasury), 20e6);
        assertEq(usdc.balanceOf(evaluator), 10e6);
        assertEq(usdc.balanceOf(provider), 70e6);
    }

    // ============================================================ tokens

    function test_feeOnTransferRejected() public {
        MockToken fot = new MockToken("FOT", 6, 100);
        vm.prank(owner);
        esc.setPaymentTokenAllowed(address(fot), true);
        fot.mint(client, AMT);
        vm.prank(client);
        fot.approve(address(esc), type(uint256).max);
        vm.prank(client);
        vm.expectRevert(WageEscrow.UnexpectedFundedAmount.selector);
        esc.openJob(provider, address(0), _expiry(), "", 0, address(fot), AMT, WINDOW, 0);

        vm.prank(client);
        uint256 id = esc.createJob(provider, evaluator, _expiry(), "", address(0), 0);
        vm.prank(provider);
        esc.setBudget(id, address(fot), AMT, "");
        vm.prank(client);
        vm.expectRevert(WageEscrow.UnexpectedFundedAmount.selector);
        esc.fund(id, address(fot), AMT, "");
    }

    function test_noReturnTokenWorks() public {
        NoReturnToken usdt = new NoReturnToken();
        vm.prank(owner);
        esc.setPaymentTokenAllowed(address(usdt), true);
        usdt.mint(client, AMT);
        vm.prank(client);
        usdt.approve(address(esc), AMT);
        vm.prank(client);
        uint256 id = esc.openJob(provider, address(0), _expiry(), "", 0, address(usdt), AMT, WINDOW, 0);
        vm.prank(client);
        esc.release(id, AMT);
        assertEq(usdt.balanceOf(provider), 95e6);
        assertEq(usdt.balanceOf(treasury), 5e6);
    }

    /// A token that answers `false` is treated like a refused transfer: the payout is owed, not lost,
    /// and claiming it fails as long as the token keeps refusing.
    function test_falseReturningTokenDefersPayout() public {
        FalseToken bad = new FalseToken();
        vm.prank(owner);
        esc.setPaymentTokenAllowed(address(bad), true);
        bad.mint(client, AMT);
        vm.prank(client);
        bad.approve(address(esc), AMT);
        vm.prank(client);
        uint256 id = esc.openJob(provider, address(0), _expiry(), "", 0, address(bad), AMT, WINDOW, 0);
        vm.prank(client);
        esc.release(id, AMT);
        uint256 fee = AMT * 500 / 10_000;
        assertEq(esc.owed(address(bad), provider), AMT - fee);
        assertEq(esc.owed(address(bad), treasury), fee);
        vm.prank(provider);
        vm.expectRevert(WageEscrow.TransferFailed.selector);
        esc.claimOwed(address(bad));
        assertEq(esc.owed(address(bad), provider), AMT - fee);
    }

    function _blacklistJob() internal returns (BlacklistToken bl, uint256 id) {
        bl = new BlacklistToken();
        vm.prank(owner);
        esc.setPaymentTokenAllowed(address(bl), true);
        bl.mint(client, AMT);
        vm.prank(client);
        bl.approve(address(esc), AMT);
        vm.prank(client);
        id = esc.openJob(provider, address(0), _expiry(), "", 0, address(bl), AMT, WINDOW, 0);
    }

    /// A blacklisted provider doesn't freeze the job: claim settles, the fee reaches the treasury,
    /// and the provider's share waits in `owed` until the provider can receive it.
    function test_blacklistedProvider_claimSettles_thenClaimOwed() public {
        (BlacklistToken bl, uint256 id) = _blacklistJob();
        _submit(id);
        bl.setBlocked(provider, true);
        vm.warp(block.timestamp + WINDOW);
        esc.claim(id);
        uint256 fee = AMT * 500 / 10_000;
        assertEq(uint8(_status(id)), uint8(WageEscrow.JobStatus.Completed));
        assertEq(bl.balanceOf(treasury), fee);
        assertEq(bl.balanceOf(provider), 0);
        assertEq(esc.owed(address(bl), provider), AMT - fee);

        vm.prank(provider);
        vm.expectRevert(WageEscrow.TransferFailed.selector);
        esc.claimOwed(address(bl));

        bl.setBlocked(provider, false);
        vm.expectEmit(address(esc));
        emit WageEscrow.OwedClaimed(address(bl), provider, AMT - fee);
        vm.prank(provider);
        esc.claimOwed(address(bl));
        assertEq(bl.balanceOf(provider), AMT - fee);
        assertEq(esc.owed(address(bl), provider), 0);
        assertEq(bl.balanceOf(address(esc)), 0);

        vm.prank(provider);
        vm.expectRevert(WageEscrow.ZeroAmount.selector);
        esc.claimOwed(address(bl));
    }

    /// A blacklisted client can still be refunded on paper: the refund is owed, the job closes.
    function test_blacklistedClient_refundDeferred() public {
        (BlacklistToken bl, uint256 id) = _blacklistJob();
        bl.setBlocked(client, true);
        vm.warp(uint256(esc.getJob(id).expiredAt));
        esc.claimRefund(id);
        assertEq(esc.owed(address(bl), client), AMT);
        assertEq(bl.balanceOf(address(esc)), AMT);
        // Nobody else can take it.
        vm.prank(provider);
        vm.expectRevert(WageEscrow.ZeroAmount.selector);
        esc.claimOwed(address(bl));
    }

    function test_tokenDelistedAfterSetBudgetCannotFund() public {
        vm.prank(client);
        uint256 id = esc.createJob(provider, evaluator, _expiry(), "", address(0), 0);
        vm.prank(provider);
        esc.setBudget(id, address(usdc), AMT, "");
        vm.prank(owner);
        esc.setPaymentTokenAllowed(address(usdc), false);
        vm.prank(client);
        vm.expectRevert(WageEscrow.PaymentTokenNotAllowed.selector);
        esc.fund(id, address(usdc), AMT, "");
    }

    // ============================================================ pause

    function test_fundingPauseBlocksOnlyFunding() public {
        uint256 a = _open(address(0)); // complete
        uint256 b = _open(address(0)); // claim
        uint256 c = _open(address(0)); // withdraw
        uint256 d = _open(address(0)); // dispute + resolve
        uint256 e = _open(address(0)); // claimRefund
        uint256 f = _open(evaluator); // reject
        vm.prank(client);
        uint256 open = esc.createJob(provider, evaluator, _expiry(), "", address(0), 0);
        vm.prank(provider);
        esc.setBudget(open, address(usdc), AMT, "");

        vm.prank(owner);
        esc.setFundingPaused(true);
        assertTrue(esc.fundingPaused());

        vm.startPrank(client);
        vm.expectRevert(WageEscrow.FundingIsPaused.selector);
        esc.openJob(provider, address(0), _expiry(), "", 0, address(usdc), AMT, WINDOW, 0);
        vm.expectRevert(WageEscrow.FundingIsPaused.selector);
        esc.createJob(provider, evaluator, _expiry(), "", address(0), 0);
        vm.expectRevert(WageEscrow.FundingIsPaused.selector);
        esc.fund(open, address(usdc), AMT, "");
        vm.stopPrank();

        _submit(a);
        _submit(b);
        vm.prank(client);
        esc.release(a, 1e6);
        vm.prank(client);
        esc.complete(a, "", "");
        vm.warp(block.timestamp + WINDOW);
        esc.claim(b);
        vm.prank(provider);
        esc.withdraw(c);
        _dispute(d);
        vm.prank(arbiter);
        esc.resolve(d, 5_000, "");
        vm.prank(evaluator);
        esc.reject(f, "", "");
        vm.warp(esc.getJob(e).expiredAt);
        esc.claimRefund(e);
        assertEq(usdc.balanceOf(address(esc)), 0);
    }

    // ============================================================ hooks

    function test_hooks_whitelistedReceivesBeforeAfter() public {
        MockHook hook = new MockHook();
        vm.prank(owner);
        esc.setHookWhitelist(address(hook), true);

        vm.prank(client);
        uint256 id = esc.createJob(provider, evaluator, _expiry(), "", address(hook), 0);
        assertEq(hook.count(), 0); // createJob is not hooked
        vm.prank(provider);
        esc.setBudget(id, address(usdc), AMT, "p1");
        vm.prank(client);
        esc.fund(id, address(usdc), AMT, "p2");
        vm.prank(client);
        esc.release(id, 10e6);
        vm.prank(provider);
        esc.submit(id, bytes32("d"), "p3");
        vm.prank(evaluator);
        esc.complete(id, bytes32("r"), "p4");

        assertEq(hook.count(), 10);
        _assertCall(hook, 0, true, id, WageEscrow.setBudget.selector, abi.encode(provider, address(usdc), AMT, bytes("p1")));
        _assertCall(hook, 1, false, id, WageEscrow.setBudget.selector, abi.encode(provider, address(usdc), AMT, bytes("p1")));
        _assertCall(hook, 2, true, id, WageEscrow.fund.selector, abi.encode(client, bytes("p2")));
        _assertCall(hook, 3, false, id, WageEscrow.fund.selector, abi.encode(client, bytes("p2")));
        _assertCall(hook, 4, true, id, WageEscrow.release.selector, abi.encode(client, uint256(10e6)));
        _assertCall(hook, 5, false, id, WageEscrow.release.selector, abi.encode(client, uint256(10e6)));
        _assertCall(hook, 6, true, id, WageEscrow.submit.selector, abi.encode(provider, bytes32("d"), bytes("p3")));
        _assertCall(hook, 7, false, id, WageEscrow.submit.selector, abi.encode(provider, bytes32("d"), bytes("p3")));
        _assertCall(hook, 8, true, id, WageEscrow.complete.selector, abi.encode(evaluator, bytes32("r"), bytes("p4")));
        _assertCall(hook, 9, false, id, WageEscrow.complete.selector, abi.encode(evaluator, bytes32("r"), bytes("p4")));
    }

    function test_hooks_rejectAndWithdrawHooked() public {
        MockHook hook = new MockHook();
        vm.prank(owner);
        esc.setHookWhitelist(address(hook), true);
        uint256 id = _create8183(address(hook));
        vm.prank(evaluator);
        esc.reject(id, bytes32("x"), "o");
        _assertCall(hook, 4, true, id, WageEscrow.reject.selector, abi.encode(evaluator, bytes32("x"), bytes("o")));

        uint256 id2 = _create8183(address(hook));
        uint256 n = hook.count();
        vm.prank(provider);
        esc.withdraw(id2);
        _assertCall(hook, n, true, id2, WageEscrow.withdraw.selector, abi.encode(provider));
        _assertCall(hook, n + 1, false, id2, WageEscrow.withdraw.selector, abi.encode(provider));
    }

    function _assertCall(MockHook hook, uint256 i, bool before, uint256 id, bytes4 sel, bytes memory data)
        internal
        view
    {
        MockHook.Call memory c = hook.callAt(i);
        assertEq(c.before, before, "before");
        assertEq(c.jobId, id, "jobId");
        assertEq(c.selector, sel, "selector");
        assertEq(c.data, data, "data");
    }

    function test_hooks_notWhitelistedReverts() public {
        MockHook hook = new MockHook();
        vm.prank(client);
        vm.expectRevert(WageEscrow.HookNotWhitelisted.selector);
        esc.createJob(provider, evaluator, _expiry(), "", address(hook), 0);

        NotAHook nah = new NotAHook();
        vm.prank(owner);
        esc.setHookWhitelist(address(nah), true);
        vm.prank(client);
        vm.expectRevert(WageEscrow.InvalidHook.selector);
        esc.createJob(provider, evaluator, _expiry(), "", address(nah), 0);

        vm.prank(owner);
        vm.expectRevert(WageEscrow.ZeroAddress.selector);
        esc.setHookWhitelist(address(0), false);
        assertTrue(esc.whitelistedHooks(address(0)));
    }

    function test_hooks_revertingHookBlocks_butExitsWork() public {
        RevertingHook hook = new RevertingHook();
        vm.prank(owner);
        esc.setHookWhitelist(address(hook), true);
        uint256 id = _create8183(address(hook));
        _submit(id);
        hook.setBlocked(WageEscrow.complete.selector);
        vm.prank(evaluator);
        vm.expectRevert(bytes("hook says no"));
        esc.complete(id, "", "");

        // claimRefund is never hooked
        vm.warp(uint256(esc.getJob(id).expiredAt) + 1 hours);
        esc.claimRefund(id);
        assertEq(uint8(_status(id)), uint8(WageEscrow.JobStatus.Expired));

        // dispute / resolve are never hooked
        uint256 id2 = _create8183(address(hook));
        hook.setBlocked(WageEscrow.reject.selector);
        vm.prank(evaluator);
        vm.expectRevert(bytes("hook says no"));
        esc.reject(id2, "", "");
        _dispute(id2);
        vm.prank(arbiter);
        esc.resolve(id2, 0, "");
        assertEq(uint8(_status(id2)), uint8(WageEscrow.JobStatus.Rejected));
        assertEq(usdc.balanceOf(address(esc)), 0);
    }

    function test_hooks_reentrancyBlocked() public {
        ReentrantHook hook = new ReentrantHook(esc);
        vm.prank(owner);
        esc.setHookWhitelist(address(hook), true);
        uint256 id = _create8183(address(hook));
        _submit(id);
        vm.prank(evaluator);
        vm.expectRevert(WageEscrow.Reentrancy.selector);
        esc.complete(id, "", "");
    }

    // ============================================================ ERC-8183 standard flow

    function test_erc8183_standardFlow() public {
        uint48 exp = _expiry();
        vm.expectEmit(address(esc));
        emit JobCreated(1, client, address(0), evaluator, exp, address(0));
        vm.prank(client);
        uint256 id = esc.createJob(address(0), evaluator, exp, "standard", address(0), 0);

        vm.prank(provider);
        vm.expectRevert(WageEscrow.Unauthorized.selector);
        esc.setProvider(id, provider, 7);
        vm.prank(client);
        vm.expectRevert(WageEscrow.ProviderNotSet.selector);
        esc.fund(id, address(0), 0, "");

        vm.expectEmit(address(esc));
        emit ProviderSet(id, provider, 7);
        vm.prank(client);
        esc.setProvider(id, provider, 7);
        vm.prank(client);
        vm.expectRevert(WageEscrow.WrongStatus.selector); // already set
        esc.setProvider(id, stranger, 1);

        address receiver = makeAddr("receiver");
        vm.prank(provider);
        vm.expectRevert(WageEscrow.InvalidReceiver.selector);
        esc.setPayoutReceiver(id, address(esc));
        vm.expectEmit(address(esc));
        emit PayoutReceiverSet(id, receiver);
        vm.prank(provider);
        esc.setPayoutReceiver(id, receiver);

        vm.prank(client);
        vm.expectRevert(WageEscrow.Unauthorized.selector);
        esc.setBudget(id, address(usdc), AMT, "");
        vm.prank(provider);
        vm.expectRevert(WageEscrow.PaymentTokenNotAllowed.selector);
        esc.setBudget(id, address(0xbeef), AMT, "");
        vm.expectEmit(address(esc));
        emit BudgetSet(id, address(usdc), AMT);
        vm.prank(provider);
        esc.setBudget(id, address(usdc), AMT, "");

        vm.startPrank(client);
        vm.expectRevert(WageEscrow.PaymentTokenMismatch.selector);
        esc.fund(id, address(0xbeef), AMT, "");
        vm.expectRevert(WageEscrow.BudgetMismatch.selector);
        esc.fund(id, address(usdc), AMT - 1, "");
        vm.stopPrank();
        vm.prank(stranger);
        vm.expectRevert(WageEscrow.Unauthorized.selector);
        esc.fund(id, address(usdc), AMT, "");

        vm.expectEmit(address(esc));
        emit JobFunded(id, client, AMT);
        vm.prank(client);
        esc.fund(id, address(usdc), AMT, "");
        assertEq(esc.termsOf(id).reviewWindow, 0);

        vm.prank(stranger);
        vm.expectRevert(WageEscrow.Unauthorized.selector);
        esc.submit(id, "", "");
        vm.expectEmit(address(esc));
        emit JobSubmitted(id, provider, bytes32("ipfs"));
        vm.prank(provider);
        esc.submit(id, bytes32("ipfs"), "");

        vm.expectEmit(address(esc));
        emit PlatformFeePaid(id, treasury, 5e6);
        vm.expectEmit(address(esc));
        emit PaymentReleased(id, receiver, 95e6);
        vm.expectEmit(address(esc));
        emit JobCompleted(id, evaluator, bytes32("good"));
        vm.prank(evaluator);
        esc.complete(id, bytes32("good"), "");
        assertEq(usdc.balanceOf(receiver), 95e6);
        assertEq(usdc.balanceOf(provider), 0);
        assertEq(uint8(_status(id)), uint8(WageEscrow.JobStatus.Completed));
    }

    function test_erc8183_openJobGuards() public {
        vm.prank(client);
        uint256 id = esc.createJob(provider, evaluator, _expiry(), "", address(0), 0);
        vm.prank(client);
        vm.expectRevert(WageEscrow.ZeroAddress.selector);
        esc.createJob(provider, address(0), _expiry(), "", address(0), 0);
        vm.warp(esc.getJob(id).expiredAt);
        vm.prank(provider);
        vm.expectRevert(WageEscrow.WrongStatus.selector);
        esc.setBudget(id, address(usdc), AMT, "");
        vm.prank(provider);
        vm.expectRevert(WageEscrow.WrongStatus.selector);
        esc.setPayoutReceiver(id, stranger);
        vm.prank(client);
        vm.expectRevert(WageEscrow.WrongStatus.selector);
        esc.fund(id, address(0), 0, "");
    }

    function test_erc8183_zeroBudgetOpenSubmit() public {
        vm.prank(client);
        uint256 id = esc.createJob(provider, evaluator, _expiry(), "", address(0), 0);
        vm.prank(provider);
        esc.submit(id, "free", "");
        vm.prank(evaluator);
        esc.complete(id, "", "");
        assertEq(uint8(_status(id)), uint8(WageEscrow.JobStatus.Completed));
    }

    function test_submitAfterExpiryReverts() public {
        uint256 id = _open(address(0));
        vm.warp(esc.getJob(id).expiredAt);
        vm.prank(provider);
        vm.expectRevert(WageEscrow.WrongStatus.selector);
        esc.submit(id, "", "");
    }

    // ============================================================ admin

    function test_admin_onlyOwner() public {
        vm.startPrank(stranger);
        vm.expectRevert(WageEscrow.NotOwner.selector);
        esc.setPaymentTokenAllowed(address(usdc), false);
        vm.expectRevert(WageEscrow.NotOwner.selector);
        esc.setPlatformFee(0, treasury);
        vm.expectRevert(WageEscrow.NotOwner.selector);
        esc.setEvaluatorFee(0);
        vm.expectRevert(WageEscrow.NotOwner.selector);
        esc.setHookWhitelist(address(1), true);
        vm.expectRevert(WageEscrow.NotOwner.selector);
        esc.setArbiter(stranger);
        vm.expectRevert(WageEscrow.NotOwner.selector);
        esc.setFundingPaused(true);
        vm.expectRevert(WageEscrow.NotOwner.selector);
        esc.transferOwnership(stranger);
        vm.stopPrank();

        vm.startPrank(owner);
        vm.expectRevert(WageEscrow.ZeroAddress.selector);
        esc.setArbiter(address(0));
        vm.expectRevert(WageEscrow.ZeroAddress.selector);
        esc.setPaymentTokenAllowed(address(0), true);
        esc.setArbiter(stranger);
        vm.stopPrank();
        assertEq(esc.arbiter(), stranger);
    }

    function test_admin_twoStepOwnership() public {
        vm.prank(owner);
        esc.transferOwnership(stranger);
        assertEq(esc.owner(), owner);
        vm.prank(client);
        vm.expectRevert(WageEscrow.NotPendingOwner.selector);
        esc.acceptOwnership();
        vm.prank(stranger);
        esc.acceptOwnership();
        assertEq(esc.owner(), stranger);
        assertEq(esc.pendingOwner(), address(0));
    }

    function test_constructorValidation() public {
        vm.expectRevert(WageEscrow.ZeroAddress.selector);
        new WageEscrow(address(0), arbiter, treasury, 0);
        vm.expectRevert(WageEscrow.ZeroAddress.selector);
        new WageEscrow(owner, address(0), treasury, 0);
        vm.expectRevert(WageEscrow.ZeroAddress.selector);
        new WageEscrow(owner, arbiter, address(0), 0);
        assertEq(esc.platformFeeBP(), 500);
        assertEq(esc.platformTreasury(), treasury);
        assertEq(esc.evaluatorFeeBP(), 0);
        assertEq(esc.EVALUATION_GRACE_PERIOD(), 1 hours);
    }

    function test_remainingView() public {
        vm.prank(client);
        uint256 open = esc.createJob(provider, evaluator, _expiry(), "", address(0), 0);
        vm.prank(provider);
        esc.setBudget(open, address(usdc), AMT, "");
        assertEq(esc.remaining(open), 0); // nothing escrowed yet
        uint256 id = _open(address(0));
        vm.prank(client);
        esc.release(id, 1e6);
        assertEq(esc.remaining(id), 99e6);
        vm.prank(provider);
        esc.withdraw(id);
        assertEq(esc.remaining(id), 0);
    }
}

/// Fuzz: any sequence of partial releases followed by any exit conserves funds exactly.
contract WageEscrowFuzzTest is WageEscrowBase {
    function testFuzz_conservation(
        uint256 budget,
        uint256[6] memory releases,
        uint16 bps,
        uint8 exit,
        uint16 platformFee,
        uint16 evalFee,
        bool thirdParty
    ) public {
        budget = bound(budget, 1, 1e33);
        vm.startPrank(owner);
        esc.setPlatformFee(bound(platformFee, 0, 2_000), treasury);
        esc.setEvaluatorFee(bound(evalFee, 0, 1_000));
        vm.stopPrank();
        usdc.mint(client, budget);

        uint256 total0 = _sum();
        uint256 client0 = usdc.balanceOf(client);
        uint256 id = _openFuzz(budget, thirdParty ? evaluator : address(0));
        assertEq(usdc.balanceOf(address(esc)), budget);

        uint256 released = _releaseSome(id, budget, releases, thirdParty);
        assertEq(esc.getJob(id).settledAmount, released);
        if (released < budget) _exit(id, uint8(bound(exit, 0, 6)), uint16(bound(bps, 0, 10_000)), thirdParty);
        _checkConserved(id, budget, total0, client0);
    }

    function _checkConserved(uint256 id, uint256 budget, uint256 total0, uint256 client0) internal view {
        assertTrue(uint8(_status(id)) >= uint8(WageEscrow.JobStatus.Completed), "terminal");
        assertEq(esc.remaining(id), 0);
        assertFalse(esc.isDisputed(id));
        // the job's escrow returned to zero, and every token went to one of the parties
        assertEq(usdc.balanceOf(address(esc)), 0, "escrow balance");
        assertEq(_sum(), total0, "no tokens created or lost");
        uint256 paidOut = usdc.balanceOf(provider) + usdc.balanceOf(treasury) + usdc.balanceOf(evaluator);
        uint256 refunded = usdc.balanceOf(client) - (client0 - budget);
        assertEq(paidOut + refunded, budget, "sum of transfers == budget");
    }

    function _openFuzz(uint256 budget, address eval) internal returns (uint256) {
        vm.prank(client);
        return esc.openJob(provider, eval, _expiry(), "", 0, address(usdc), budget, WINDOW, 0);
    }

    function _releaseSome(uint256 id, uint256 budget, uint256[6] memory releases, bool thirdParty)
        internal
        returns (uint256 released)
    {
        for (uint256 i; i < releases.length; i++) {
            uint256 rem = budget - released;
            if (rem == 0) break;
            uint256 amt = bound(releases[i], 1, rem);
            vm.prank(i % 2 == 0 || !thirdParty ? client : evaluator);
            esc.release(id, amt);
            released += amt;
        }
    }

    function _exit(uint256 id, uint8 exit, uint16 bps, bool thirdParty) internal {
        if (exit == 0) {
            _submit(id);
            vm.prank(thirdParty ? evaluator : client);
            esc.complete(id, "", "");
        } else if (exit == 1) {
            _dispute(id);
            vm.prank(arbiter);
            esc.resolve(id, bps, "");
        } else if (exit == 2) {
            _submit(id);
            vm.warp(block.timestamp + WINDOW);
            esc.claim(id);
        } else if (exit == 3) {
            vm.prank(provider);
            esc.withdraw(id);
        } else if (exit == 4) {
            _submit(id);
            vm.prank(provider);
            esc.dispute(id, "");
            vm.warp(block.timestamp + 30 days);
            esc.resolveTimeout(id);
        } else if (exit == 5) {
            vm.warp(esc.getJob(id).expiredAt);
            esc.claimRefund(id);
        } else if (thirdParty) {
            vm.prank(evaluator);
            esc.reject(id, "", "");
        } else {
            uint256 rem = esc.remaining(id);
            vm.prank(client);
            esc.release(id, rem);
        }
    }

    function testFuzz_payoutSplitExact(uint256 budget, uint16 bps, uint16 platformFee, uint16 evalFee) public {
        budget = bound(budget, 1, 1e33);
        bps = uint16(bound(bps, 0, 10_000));
        platformFee = uint16(bound(platformFee, 0, 2_000));
        evalFee = uint16(bound(evalFee, 0, 1_000));
        vm.startPrank(owner);
        esc.setPlatformFee(platformFee, treasury);
        esc.setEvaluatorFee(evalFee);
        vm.stopPrank();
        usdc.mint(client, budget);
        uint256 c0 = usdc.balanceOf(client);

        vm.prank(client);
        uint256 id = esc.openJob(provider, evaluator, _expiry(), "", 0, address(usdc), budget, WINDOW, 0);
        _dispute(id);
        vm.prank(arbiter);
        esc.resolve(id, bps, "");

        uint256 share = budget * bps / 10_000;
        uint256 pf = share * platformFee / 10_000;
        uint256 ef = share * evalFee / 10_000;
        assertEq(usdc.balanceOf(treasury), pf);
        assertEq(usdc.balanceOf(evaluator), ef);
        assertEq(usdc.balanceOf(provider), share - pf - ef);
        assertEq(c0 - usdc.balanceOf(client), share);
        assertEq(usdc.balanceOf(provider) + usdc.balanceOf(treasury) + usdc.balanceOf(evaluator) + usdc.balanceOf(client), c0);
    }

    function _sum() internal view returns (uint256) {
        return usdc.balanceOf(client) + usdc.balanceOf(provider) + usdc.balanceOf(treasury) + usdc.balanceOf(evaluator)
            + usdc.balanceOf(address(esc));
    }
}
