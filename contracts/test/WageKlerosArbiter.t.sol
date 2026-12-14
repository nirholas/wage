// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {WageEscrow} from "../src/WageEscrow.sol";
import {WageKlerosArbiter, IArbitratorV2, IArbitrableV2} from "../src/WageKlerosArbiter.sol";
import {MockToken, MockArbitrator} from "./Mocks.sol";

contract RejectsEther {
    function escalate(WageKlerosArbiter k, uint256 jobId) external payable {
        k.escalate{value: msg.value}(jobId);
    }
}

contract WageKlerosArbiterTest is Test {
    WageEscrow esc;
    WageKlerosArbiter k;
    MockArbitrator kleros;
    MockToken usdc;
    address owner = makeAddr("owner");
    address operator = makeAddr("operator");
    address treasury = makeAddr("treasury");
    address client = makeAddr("client");
    address provider = makeAddr("provider");
    address evaluator = makeAddr("evaluator");
    address stranger = makeAddr("stranger");
    uint256 constant AMT = 100e6;
    uint256 constant COST = 0.01 ether;

    event DisputeRequest(IArbitratorV2 indexed _arbitrator, uint256 indexed _arbitratorDisputeID, uint256 _templateId);
    event Ruling(IArbitratorV2 indexed _arbitrator, uint256 indexed _disputeID, uint256 _ruling);

    function setUp() public {
        vm.warp(1_800_000_000);
        esc = new WageEscrow(owner, owner, treasury, 500);
        kleros = new MockArbitrator();
        k = new WageKlerosArbiter(esc, IArbitratorV2(address(kleros)), "", 7, operator, owner);
        usdc = new MockToken("USDC", 6, 0);
        vm.startPrank(owner);
        esc.setArbiter(address(k));
        esc.setPaymentTokenAllowed(address(usdc), true);
        vm.stopPrank();
        usdc.mint(client, 1_000e6);
        vm.prank(client);
        usdc.approve(address(esc), type(uint256).max);
        vm.deal(client, 1 ether);
        vm.deal(provider, 1 ether);
        vm.deal(stranger, 1 ether);
        vm.deal(evaluator, 1 ether);
        vm.deal(operator, 1 ether);
    }

    function _disputedJob() internal returns (uint256 id) {
        vm.prank(client);
        id = esc.openJob(provider, evaluator, uint48(block.timestamp + 7 days), "", 0, address(usdc), AMT, 3 days, 0);
        vm.prank(provider);
        esc.submit(id, "work", "");
        vm.prank(client);
        esc.dispute(id, "bad");
    }

    function _propose(uint256 id, uint16 bps) internal {
        vm.prank(operator);
        k.propose(id, bps, "operator");
    }

    // ------------------------------------------------------------ optimistic path

    function test_proposeThenExecute() public {
        uint256 id = _disputedJob();
        _propose(id, 7_000);
        (uint40 deadline, uint16 bps,,,,) = k.cases(id);
        assertEq(deadline, block.timestamp + 3 days);
        assertEq(bps, 7_000);

        vm.warp(block.timestamp + 3 days - 1);
        vm.expectRevert(WageKlerosArbiter.TooEarly.selector);
        k.execute(id);
        vm.warp(block.timestamp + 1);
        vm.prank(stranger);
        k.execute(id);

        // 70 to provider side: fee 3.5 -> provider 66.5; client 30
        assertEq(usdc.balanceOf(provider), 66.5e6);
        assertEq(usdc.balanceOf(treasury), 3.5e6);
        assertEq(usdc.balanceOf(client), 1_000e6 - 70e6);
        assertEq(uint8(esc.getJob(id).status), uint8(WageEscrow.JobStatus.Completed));
        vm.expectRevert(WageKlerosArbiter.AlreadyDone.selector);
        k.execute(id);
    }

    function test_propose_guards() public {
        uint256 id = _disputedJob();
        vm.prank(stranger);
        vm.expectRevert(WageKlerosArbiter.NotOperator.selector);
        k.propose(id, 0, "");
        vm.prank(operator);
        vm.expectRevert(WageKlerosArbiter.BadBps.selector);
        k.propose(id, 10_001, "");
        vm.prank(operator);
        vm.expectRevert(WageKlerosArbiter.NotDisputed.selector);
        k.propose(id + 1, 0, "");
        _propose(id, 0);
        vm.prank(operator);
        vm.expectRevert(WageKlerosArbiter.AlreadyProposed.selector);
        k.propose(id, 1, "");
        vm.expectRevert(WageKlerosArbiter.NoProposal.selector);
        k.execute(id + 1);
    }

    function test_proposalWindowSnapshotAtPropose() public {
        uint256 id = _disputedJob();
        _propose(id, 10_000);
        vm.prank(owner);
        k.setProposalWindow(30 days);
        vm.warp(block.timestamp + 3 days);
        k.execute(id);
        assertEq(usdc.balanceOf(provider), 95e6);
    }

    // ------------------------------------------------------------ escalation

    function test_escalate_paysCostRefundsExcess() public {
        uint256 id = _disputedJob();
        _propose(id, 10_000);
        uint256 before = client.balance;
        vm.expectEmit(address(k));
        emit DisputeRequest(IArbitratorV2(address(kleros)), 0, 7);
        vm.prank(client);
        uint256 disputeID = k.escalate{value: COST + 0.5 ether}(id);
        assertEq(disputeID, 0);
        assertEq(before - client.balance, COST);
        assertEq(kleros.received(), COST);
        assertEq(address(k).balance, 0);
        assertEq(kleros.lastChoices(), 2);
        assertEq(k.jobIdOfDispute(0), id);
        (,, bool escalated,,, uint256 storedId) = k.cases(id);
        assertTrue(escalated);
        assertEq(storedId, 0);

        // execute is blocked for good, even after the window
        vm.warp(block.timestamp + 10 days);
        vm.expectRevert(WageKlerosArbiter.AlreadyEscalated.selector);
        k.execute(id);
        vm.prank(provider);
        vm.expectRevert(WageKlerosArbiter.AlreadyEscalated.selector);
        k.escalate{value: COST}(id);
    }

    function test_escalate_insufficientFee() public {
        uint256 id = _disputedJob();
        _propose(id, 0);
        vm.prank(provider);
        vm.expectRevert(abi.encodeWithSelector(WageKlerosArbiter.InsufficientFee.selector, COST));
        k.escalate{value: COST - 1}(id);
        vm.prank(provider);
        k.escalate{value: COST}(id);
    }

    function test_escalate_onlyParties() public {
        uint256 id = _disputedJob();
        _propose(id, 0);
        vm.prank(stranger);
        vm.expectRevert(WageKlerosArbiter.NotParty.selector);
        k.escalate{value: COST}(id);
        vm.prank(evaluator);
        vm.expectRevert(WageKlerosArbiter.NotParty.selector);
        k.escalate{value: COST}(id);
        vm.prank(operator);
        vm.expectRevert(WageKlerosArbiter.NotParty.selector);
        k.escalate{value: COST}(id);
    }

    function test_escalate_timing() public {
        uint256 id = _disputedJob();
        // no proposal: only after NO_PROPOSAL_DELAY
        vm.warp(block.timestamp + 7 days - 1);
        vm.prank(client);
        vm.expectRevert(WageKlerosArbiter.TooEarly.selector);
        k.escalate{value: COST}(id);
        vm.warp(block.timestamp + 1);
        vm.prank(client);
        k.escalate{value: COST}(id);
        vm.prank(operator);
        vm.expectRevert(WageKlerosArbiter.AlreadyEscalated.selector);
        k.propose(id, 0, "");

        // with a proposal: only before its deadline
        uint256 id2 = _disputedJob();
        _propose(id2, 5_000);
        vm.warp(block.timestamp + 3 days);
        vm.prank(provider);
        vm.expectRevert(WageKlerosArbiter.TooLate.selector);
        k.escalate{value: COST}(id2);
    }

    function test_escalate_notDisputed() public {
        uint256 id = _disputedJob();
        _propose(id, 5_000);
        vm.warp(block.timestamp + 3 days);
        k.execute(id);
        vm.prank(client);
        vm.expectRevert(WageKlerosArbiter.NotDisputed.selector);
        k.escalate{value: COST}(id);
    }

    function test_escalate_extraDataSetting() public {
        vm.prank(owner);
        k.setArbitratorExtraData(hex"0102");
        assertEq(k.arbitrationCost(), 2 * COST);
        uint256 id = _disputedJob();
        _propose(id, 0);
        vm.prank(client);
        vm.expectRevert(abi.encodeWithSelector(WageKlerosArbiter.InsufficientFee.selector, 2 * COST));
        k.escalate{value: COST}(id);
        vm.prank(client);
        k.escalate{value: 2 * COST}(id);
        assertEq(kleros.lastExtraData(), hex"0102");
    }

    function test_escalate_refundFailureReverts() public {
        RejectsEther c = new RejectsEther();
        // the contract is not a party, so use a job where it is the client
        usdc.mint(address(c), AMT);
        vm.prank(address(c));
        usdc.approve(address(esc), AMT);
        vm.prank(address(c));
        uint256 id = esc.openJob(provider, address(0), uint48(block.timestamp + 7 days), "", 0, address(usdc), AMT, 3 days, 0);
        vm.prank(address(c));
        esc.dispute(id, "");
        _propose(id, 0);
        vm.deal(address(this), 1 ether);
        vm.expectRevert(WageKlerosArbiter.RefundFailed.selector);
        c.escalate{value: COST + 1}(k, id);
        c.escalate{value: COST}(k, id); // exact amount: no refund needed
    }

    // ------------------------------------------------------------ rulings

    function _escalated() internal returns (uint256 id, uint256 disputeID) {
        id = _disputedJob();
        _propose(id, 5_000);
        vm.prank(client);
        disputeID = k.escalate{value: COST}(id);
    }

    function test_rule_providerWins() public {
        (uint256 id, uint256 d) = _escalated();
        vm.expectEmit(address(k));
        emit Ruling(IArbitratorV2(address(kleros)), d, 1);
        kleros.giveRuling(k, d, 1);
        assertEq(usdc.balanceOf(provider), 95e6);
        assertEq(usdc.balanceOf(treasury), 5e6);
        assertEq(uint8(esc.getJob(id).status), uint8(WageEscrow.JobStatus.Completed));
    }

    function test_rule_clientWins() public {
        (uint256 id, uint256 d) = _escalated();
        kleros.giveRuling(k, d, 2);
        assertEq(usdc.balanceOf(provider), 0);
        assertEq(usdc.balanceOf(client), 1_000e6);
        assertEq(uint8(esc.getJob(id).status), uint8(WageEscrow.JobStatus.Rejected));
    }

    function test_rule_refusedSplits() public {
        (uint256 id, uint256 d) = _escalated();
        kleros.giveRuling(k, d, 0);
        assertEq(usdc.balanceOf(provider), 47.5e6);
        assertEq(usdc.balanceOf(treasury), 2.5e6);
        assertEq(usdc.balanceOf(client), 1_000e6 - 50e6);
        assertFalse(esc.isDisputed(id));
    }

    function test_rule_guards() public {
        (, uint256 d) = _escalated();
        vm.prank(stranger);
        vm.expectRevert(WageKlerosArbiter.NotArbitrator.selector);
        k.rule(d, 1);
        vm.expectRevert(WageKlerosArbiter.UnknownDispute.selector);
        kleros.giveRuling(k, d + 1, 1);
        vm.expectRevert(WageKlerosArbiter.InvalidRuling.selector);
        kleros.giveRuling(k, d, 3);
        kleros.giveRuling(k, d, 1);
        vm.expectRevert(WageKlerosArbiter.AlreadyDone.selector);
        kleros.giveRuling(k, d, 2);
    }

    function test_rule_afterEscrowTimeoutIsRecordedOnly() public {
        (uint256 id, uint256 d) = _escalated();
        vm.warp(block.timestamp + 30 days);
        esc.resolveTimeout(id);
        kleros.giveRuling(k, d, 1); // does not revert, funds already split
        assertEq(usdc.balanceOf(provider), 50e6);
        (,,, bool done,,) = k.cases(id);
        assertTrue(done);
    }

    function test_twoJobsTwoDisputes() public {
        (uint256 id1, uint256 d1) = _escalated();
        (uint256 id2, uint256 d2) = _escalated();
        assertEq(d1, 0);
        assertEq(d2, 1);
        kleros.giveRuling(k, d2, 2);
        kleros.giveRuling(k, d1, 1);
        assertEq(uint8(esc.getJob(id1).status), uint8(WageEscrow.JobStatus.Completed));
        assertEq(uint8(esc.getJob(id2).status), uint8(WageEscrow.JobStatus.Rejected));
    }

    // ------------------------------------------------------------ admin

    function test_admin() public {
        vm.startPrank(stranger);
        vm.expectRevert(WageKlerosArbiter.NotOwner.selector);
        k.setOperator(stranger);
        vm.expectRevert(WageKlerosArbiter.NotOwner.selector);
        k.setProposalWindow(1 days);
        vm.expectRevert(WageKlerosArbiter.NotOwner.selector);
        k.setArbitratorExtraData("");
        vm.expectRevert(WageKlerosArbiter.NotOwner.selector);
        k.setTemplateId(1);
        vm.expectRevert(WageKlerosArbiter.NotOwner.selector);
        k.transferOwnership(stranger);
        vm.stopPrank();

        vm.startPrank(owner);
        vm.expectRevert(WageKlerosArbiter.BadWindow.selector);
        k.setProposalWindow(1 hours - 1);
        vm.expectRevert(WageKlerosArbiter.BadWindow.selector);
        k.setProposalWindow(30 days + 1);
        vm.expectRevert(WageKlerosArbiter.ZeroAddress.selector);
        k.setOperator(address(0));
        k.setProposalWindow(1 days);
        k.setOperator(stranger);
        k.setTemplateId(99);
        k.transferOwnership(stranger);
        vm.stopPrank();
        assertEq(k.proposalWindow(), 1 days);
        assertEq(k.operator(), stranger);
        assertEq(k.templateId(), 99);

        vm.prank(client);
        vm.expectRevert(WageKlerosArbiter.NotPendingOwner.selector);
        k.acceptOwnership();
        vm.prank(stranger);
        k.acceptOwnership();
        assertEq(k.owner(), stranger);
    }

    function test_constructorValidation() public {
        vm.expectRevert(WageKlerosArbiter.ZeroAddress.selector);
        new WageKlerosArbiter(WageEscrow(address(0)), IArbitratorV2(address(kleros)), "", 0, operator, owner);
        vm.expectRevert(WageKlerosArbiter.ZeroAddress.selector);
        new WageKlerosArbiter(esc, IArbitratorV2(address(0)), "", 0, operator, owner);
        vm.expectRevert(WageKlerosArbiter.ZeroAddress.selector);
        new WageKlerosArbiter(esc, IArbitratorV2(address(kleros)), "", 0, address(0), owner);
        vm.expectRevert(WageKlerosArbiter.ZeroAddress.selector);
        new WageKlerosArbiter(esc, IArbitratorV2(address(kleros)), "", 0, operator, address(0));
        assertEq(address(k.escrow()), address(esc));
        assertEq(address(k.arbitrator()), address(kleros));
        assertEq(k.proposalWindow(), 3 days);
    }
}
