// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {WageEscrow} from "../src/WageEscrow.sol";

contract MockToken {
    string public name;
    uint8 public decimals;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    uint256 public feeBps; // fee-on-transfer, burned

    event Transfer(address indexed from, address indexed to, uint256 value);

    constructor(string memory name_, uint8 decimals_, uint256 feeBps_) {
        name = name_;
        decimals = decimals_;
        feeBps = feeBps_;
    }

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        return true;
    }

    function transfer(address to, uint256 amount) external virtual returns (bool) {
        _move(msg.sender, to, amount);
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external virtual returns (bool) {
        allowance[from][msg.sender] -= amount;
        _move(from, to, amount);
        return true;
    }

    function _move(address from, address to, uint256 amount) internal {
        balanceOf[from] -= amount;
        uint256 fee = amount * feeBps / 10_000;
        balanceOf[to] += amount - fee;
        emit Transfer(from, to, amount - fee);
    }
}

/// USDT-style: transfer functions return nothing.
contract NoReturnToken {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function approve(address spender, uint256 amount) external {
        allowance[msg.sender][spender] = amount;
    }

    function transfer(address to, uint256 amount) external {
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
    }

    function transferFrom(address from, address to, uint256 amount) external {
        allowance[from][msg.sender] -= amount;
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
    }
}

/// Returns false instead of reverting.
contract FalseToken is MockToken {
    constructor() MockToken("False", 6, 0) {}

    function transfer(address, uint256) external pure override returns (bool) {
        return false;
    }
}

contract WageEscrowTest is Test {
    WageEscrow esc;
    MockToken usdc;
    address owner = makeAddr("owner");
    address arbiter = makeAddr("arbiter");
    address treasury = makeAddr("treasury");
    address buyer = makeAddr("buyer");
    address agent = makeAddr("agent");
    address stranger = makeAddr("stranger");
    bytes32 constant ID = keccak256("job-1");
    uint256 constant AMT = 46e6; // 46 USDC

    function setUp() public {
        vm.warp(1_800_000_000);
        esc = new WageEscrow(owner, arbiter, treasury, 500); // 5%
        usdc = new MockToken("USDC", 6, 0);
        vm.prank(owner);
        esc.setTokenAllowed(address(usdc), true);
        usdc.mint(buyer, 1_000e6);
        vm.prank(buyer);
        usdc.approve(address(esc), type(uint256).max);
    }

    function _fund() internal returns (bytes32 key) {
        vm.prank(buyer);
        key = esc.fund(ID, agent, address(usdc), AMT, uint40(block.timestamp + 2 days), 3 days);
    }

    function _status(bytes32 key) internal view returns (WageEscrow.Status) {
        return esc.getJob(key).status;
    }

    // ------------------------------------------------------------ happy paths

    function test_fundStoresJob() public {
        bytes32 key = _fund();
        assertEq(key, esc.keyOf(buyer, ID));
        WageEscrow.Job memory j = esc.getJob(key);
        assertEq(j.buyer, buyer);
        assertEq(j.agent, agent);
        assertEq(j.token, address(usdc));
        assertEq(j.amount, AMT);
        assertEq(j.feeBps, 500);
        assertEq(uint8(j.status), uint8(WageEscrow.Status.Funded));
        assertEq(usdc.balanceOf(address(esc)), AMT);
    }

    function test_releasePaysAgentMinusFee() public {
        bytes32 key = _fund();
        vm.prank(buyer);
        esc.release(key);
        assertEq(usdc.balanceOf(agent), 43.7e6);
        assertEq(usdc.balanceOf(treasury), 2.3e6);
        assertEq(usdc.balanceOf(address(esc)), 0);
        assertEq(uint8(_status(key)), uint8(WageEscrow.Status.Released));
    }

    function test_releaseAfterDelivered() public {
        bytes32 key = _fund();
        vm.prank(agent);
        esc.markDelivered(key);
        vm.prank(buyer);
        esc.release(key);
        assertEq(usdc.balanceOf(agent), 43.7e6);
    }

    function test_claimAfterReviewWindow() public {
        bytes32 key = _fund();
        vm.prank(agent);
        esc.markDelivered(key);
        vm.warp(block.timestamp + 3 days - 1);
        vm.expectRevert(WageEscrow.TooEarly.selector);
        esc.claim(key);
        vm.warp(block.timestamp + 1);
        vm.prank(stranger); // anyone may trigger it; money still goes to the agent
        esc.claim(key);
        assertEq(usdc.balanceOf(agent), 43.7e6);
        assertEq(usdc.balanceOf(stranger), 0);
    }

    function test_reclaimAfterMissedDeadline() public {
        bytes32 key = _fund();
        vm.prank(buyer);
        vm.expectRevert(WageEscrow.TooEarly.selector);
        esc.reclaim(key);
        vm.warp(block.timestamp + 2 days + 1);
        vm.prank(buyer);
        esc.reclaim(key);
        assertEq(usdc.balanceOf(buyer), 1_000e6);
        assertEq(uint8(_status(key)), uint8(WageEscrow.Status.Refunded));
    }

    function test_cannotReclaimAfterDelivery() public {
        bytes32 key = _fund();
        vm.prank(agent);
        esc.markDelivered(key);
        vm.warp(block.timestamp + 10 days);
        vm.prank(buyer);
        vm.expectRevert(abi.encodeWithSelector(WageEscrow.BadStatus.selector, WageEscrow.Status.Delivered));
        esc.reclaim(key);
    }

    function test_agentCancelRefundsBuyer() public {
        bytes32 key = _fund();
        vm.prank(agent);
        esc.cancel(key);
        assertEq(usdc.balanceOf(buyer), 1_000e6);
    }

    // ------------------------------------------------------------ disputes

    function test_disputeAndResolveSplit() public {
        bytes32 key = _fund();
        vm.prank(agent);
        esc.markDelivered(key);
        vm.prank(buyer);
        esc.dispute(key);
        // claim is blocked while disputed
        vm.warp(block.timestamp + 5 days);
        vm.expectRevert(abi.encodeWithSelector(WageEscrow.BadStatus.selector, WageEscrow.Status.Disputed));
        esc.claim(key);

        vm.prank(arbiter);
        esc.resolve(key, 7_500); // 75% to agent
        // agent share 34.5, fee 5% of that = 1.725, buyer 11.5
        assertEq(usdc.balanceOf(agent), 32.775e6);
        assertEq(usdc.balanceOf(treasury), 1.725e6);
        assertEq(usdc.balanceOf(buyer), 1_000e6 - AMT + 11.5e6);
        assertEq(usdc.balanceOf(address(esc)), 0);
    }

    function test_resolveFullRefund() public {
        bytes32 key = _fund();
        vm.prank(agent);
        esc.dispute(key);
        vm.prank(arbiter);
        esc.resolve(key, 0);
        assertEq(usdc.balanceOf(buyer), 1_000e6);
        assertEq(usdc.balanceOf(treasury), 0);
    }

    function test_disputeTooLateAfterWindow() public {
        bytes32 key = _fund();
        vm.prank(agent);
        esc.markDelivered(key);
        vm.warp(block.timestamp + 3 days);
        vm.prank(buyer);
        vm.expectRevert(WageEscrow.TooLate.selector);
        esc.dispute(key);
    }

    function test_resolveTimeoutSplitsEvenlyNoFee() public {
        bytes32 key = _fund();
        vm.prank(buyer);
        esc.dispute(key);
        vm.expectRevert(WageEscrow.TooEarly.selector);
        esc.resolveTimeout(key);
        vm.warp(block.timestamp + 30 days);
        esc.resolveTimeout(key);
        assertEq(usdc.balanceOf(agent), 23e6);
        assertEq(usdc.balanceOf(buyer), 1_000e6 - 23e6);
        assertEq(usdc.balanceOf(treasury), 0);
    }

    function test_onlyPartiesDispute() public {
        bytes32 key = _fund();
        vm.prank(stranger);
        vm.expectRevert(WageEscrow.NotParty.selector);
        esc.dispute(key);
    }

    function test_onlyArbiterResolves() public {
        bytes32 key = _fund();
        vm.prank(buyer);
        esc.dispute(key);
        vm.prank(owner);
        vm.expectRevert(WageEscrow.NotArbiter.selector);
        esc.resolve(key, 10_000);
        vm.prank(arbiter);
        vm.expectRevert(WageEscrow.BadBps.selector);
        esc.resolve(key, 10_001);
    }

    // ------------------------------------------------------------ access + validation

    function test_onlyBuyerReleases() public {
        bytes32 key = _fund();
        vm.prank(agent);
        vm.expectRevert(WageEscrow.NotBuyer.selector);
        esc.release(key);
        vm.prank(owner);
        vm.expectRevert(WageEscrow.NotBuyer.selector);
        esc.release(key);
    }

    function test_onlyAgentMarksDelivered() public {
        bytes32 key = _fund();
        vm.prank(buyer);
        vm.expectRevert(WageEscrow.NotAgent.selector);
        esc.markDelivered(key);
    }

    function test_markDeliveredAfterDeadlineFails() public {
        bytes32 key = _fund();
        vm.warp(block.timestamp + 2 days + 1);
        vm.prank(agent);
        vm.expectRevert(WageEscrow.TooLate.selector);
        esc.markDelivered(key);
    }

    function test_cannotDoubleSpend() public {
        bytes32 key = _fund();
        vm.prank(buyer);
        esc.release(key);
        vm.prank(buyer);
        vm.expectRevert(abi.encodeWithSelector(WageEscrow.BadStatus.selector, WageEscrow.Status.Released));
        esc.release(key);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(WageEscrow.BadStatus.selector, WageEscrow.Status.Released));
        esc.cancel(key);
    }

    function test_sameIdTwiceFails() public {
        _fund();
        vm.prank(buyer);
        vm.expectRevert(WageEscrow.JobExists.selector);
        esc.fund(ID, agent, address(usdc), AMT, uint40(block.timestamp + 2 days), 3 days);
    }

    function test_frontRunnerCannotOccupyBuyersId() public {
        usdc.mint(stranger, 1);
        vm.startPrank(stranger);
        usdc.approve(address(esc), 1);
        esc.fund(ID, agent, address(usdc), 1, uint40(block.timestamp + 1 days), 1 hours);
        vm.stopPrank();
        // the buyer's job with the same id still funds, under a different key
        bytes32 key = _fund();
        assertEq(esc.getJob(key).buyer, buyer);
        assertTrue(key != esc.keyOf(stranger, ID));
    }

    function test_fundValidation() public {
        vm.startPrank(buyer);
        vm.expectRevert(WageEscrow.TokenNotAllowed.selector);
        esc.fund(ID, agent, address(0xBEEF), AMT, uint40(block.timestamp + 1 days), 1 days);
        vm.expectRevert(WageEscrow.BadAgent.selector);
        esc.fund(ID, buyer, address(usdc), AMT, uint40(block.timestamp + 1 days), 1 days);
        vm.expectRevert(WageEscrow.BadAgent.selector);
        esc.fund(ID, address(0), address(usdc), AMT, uint40(block.timestamp + 1 days), 1 days);
        vm.expectRevert(WageEscrow.ZeroAmount.selector);
        esc.fund(ID, agent, address(usdc), 0, uint40(block.timestamp + 1 days), 1 days);
        vm.expectRevert(WageEscrow.BadDeadline.selector);
        esc.fund(ID, agent, address(usdc), AMT, uint40(block.timestamp), 1 days);
        vm.expectRevert(WageEscrow.BadReviewWindow.selector);
        esc.fund(ID, agent, address(usdc), AMT, uint40(block.timestamp + 1 days), 59 minutes);
        vm.expectRevert(WageEscrow.BadReviewWindow.selector);
        esc.fund(ID, agent, address(usdc), AMT, uint40(block.timestamp + 1 days), 31 days);
        vm.stopPrank();
    }

    function test_pauseBlocksOnlyNewFunding() public {
        bytes32 key = _fund();
        vm.prank(owner);
        esc.setFundingPaused(true);
        vm.prank(buyer);
        vm.expectRevert(WageEscrow.FundingPaused.selector);
        esc.fund(keccak256("job-2"), agent, address(usdc), AMT, uint40(block.timestamp + 2 days), 3 days);
        // existing jobs still settle
        vm.prank(buyer);
        esc.release(key);
        assertEq(usdc.balanceOf(agent), 43.7e6);
    }

    function test_feeChangeDoesNotAffectFundedJobs() public {
        bytes32 key = _fund();
        vm.prank(owner);
        esc.setFeeBps(2_000);
        vm.prank(buyer);
        esc.release(key);
        assertEq(usdc.balanceOf(treasury), 2.3e6); // still 5%
    }

    function test_adminLimits() public {
        vm.startPrank(owner);
        vm.expectRevert(WageEscrow.FeeTooHigh.selector);
        esc.setFeeBps(2_001);
        vm.expectRevert(WageEscrow.ZeroAddress.selector);
        esc.setTreasury(address(0));
        vm.stopPrank();
        vm.prank(stranger);
        vm.expectRevert(WageEscrow.NotOwner.selector);
        esc.setTokenAllowed(address(usdc), false);
    }

    function test_twoStepOwnership() public {
        vm.prank(owner);
        esc.transferOwnership(stranger);
        assertEq(esc.owner(), owner);
        vm.prank(agent);
        vm.expectRevert(WageEscrow.NotPendingOwner.selector);
        esc.acceptOwnership();
        vm.prank(stranger);
        esc.acceptOwnership();
        assertEq(esc.owner(), stranger);
    }

    // ------------------------------------------------------------ token quirks

    function test_noReturnTokenUsdtStyle() public {
        NoReturnToken usdt = new NoReturnToken();
        vm.prank(owner);
        esc.setTokenAllowed(address(usdt), true);
        usdt.mint(buyer, 100e18);
        vm.startPrank(buyer);
        usdt.approve(address(esc), 100e18);
        bytes32 key = esc.fund(ID, agent, address(usdt), 50e18, uint40(block.timestamp + 1 days), 1 days);
        esc.release(key);
        vm.stopPrank();
        assertEq(usdt.balanceOf(agent), 47.5e18);
        assertEq(usdt.balanceOf(treasury), 2.5e18);
    }

    function test_feeOnTransferRecordsReceived() public {
        MockToken fot = new MockToken("FOT", 18, 100); // 1% burned per transfer
        vm.prank(owner);
        esc.setTokenAllowed(address(fot), true);
        fot.mint(buyer, 100e18);
        vm.startPrank(buyer);
        fot.approve(address(esc), 100e18);
        bytes32 key = esc.fund(ID, agent, address(fot), 100e18, uint40(block.timestamp + 1 days), 1 days);
        vm.stopPrank();
        assertEq(esc.getJob(key).amount, 99e18);
        vm.prank(buyer);
        esc.release(key);
        assertEq(fot.balanceOf(address(esc)), 0);
    }

    function test_falseReturningTokenReverts() public {
        FalseToken ft = new FalseToken();
        vm.prank(owner);
        esc.setTokenAllowed(address(ft), true);
        ft.mint(buyer, 10e6);
        vm.startPrank(buyer);
        ft.approve(address(esc), 10e6);
        bytes32 key = esc.fund(ID, agent, address(ft), 10e6, uint40(block.timestamp + 1 days), 1 days);
        vm.expectRevert(WageEscrow.TransferFailed.selector);
        esc.release(key);
        vm.stopPrank();
    }

    // ------------------------------------------------------------ fuzz

    function testFuzz_feeMathConserves(uint96 amount, uint16 fee, uint16 agentBps) public {
        amount = uint96(bound(amount, 1, 1e30));
        fee = uint16(bound(fee, 0, 2_000));
        agentBps = uint16(bound(agentBps, 0, 10_000));
        vm.prank(owner);
        esc.setFeeBps(fee);
        usdc.mint(buyer, amount);
        uint256 before = usdc.balanceOf(buyer);
        vm.prank(buyer);
        bytes32 key = esc.fund(ID, agent, address(usdc), amount, uint40(block.timestamp + 1 days), 1 days);
        vm.prank(buyer);
        esc.dispute(key);
        vm.prank(arbiter);
        esc.resolve(key, agentBps);
        assertEq(usdc.balanceOf(address(esc)), 0);
        assertEq(
            usdc.balanceOf(agent) + usdc.balanceOf(treasury) + usdc.balanceOf(buyer), before
        );
    }
}
