// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {WageEscrow} from "../src/WageEscrow.sol";
import {IArbitrableV2} from "../src/WageKlerosArbiter.sol";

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
        if (allowance[from][msg.sender] != type(uint256).max) allowance[from][msg.sender] -= amount;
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

/// transferFrom works, transfer returns false instead of reverting.
contract FalseToken is MockToken {
    constructor() MockToken("False", 6, 0) {}

    function transfer(address, uint256) external pure override returns (bool) {
        return false;
    }
}

/// Records every before/after callback.
contract MockHook {
    struct Call {
        bool before;
        uint256 jobId;
        bytes4 selector;
        bytes data;
    }

    Call[] internal _calls;

    function supportsInterface(bytes4 id) external pure returns (bool) {
        return id == 0x01ffc9a7 || id == (this.beforeAction.selector ^ this.afterAction.selector);
    }

    function beforeAction(uint256 jobId, bytes4 selector, bytes calldata data) external virtual {
        _calls.push(Call(true, jobId, selector, data));
    }

    function afterAction(uint256 jobId, bytes4 selector, bytes calldata data) external virtual {
        _calls.push(Call(false, jobId, selector, data));
    }

    function count() external view returns (uint256) {
        return _calls.length;
    }

    function callAt(uint256 i) external view returns (Call memory) {
        return _calls[i];
    }
}

/// Reverts on a chosen selector.
contract RevertingHook is MockHook {
    bytes4 public blocked;

    function setBlocked(bytes4 sel) external {
        blocked = sel;
    }

    function beforeAction(uint256 jobId, bytes4 selector, bytes calldata data) external override {
        require(selector != blocked, "hook says no");
        _calls.push(Call(true, jobId, selector, data));
    }
}

/// Tries to re-enter the escrow from a hook callback.
contract ReentrantHook is MockHook {
    WageEscrow public esc;

    constructor(WageEscrow esc_) {
        esc = esc_;
    }

    function beforeAction(uint256 jobId, bytes4 selector, bytes calldata) external override {
        if (selector == WageEscrow.complete.selector) esc.claimRefund(jobId);
    }
}

/// Has code but no ERC-165.
contract NotAHook {
    function beforeAction(uint256, bytes4, bytes calldata) external {}
    function afterAction(uint256, bytes4, bytes calldata) external {}
}

/// Minimal Kleros v2 arbitrator stand-in.
contract MockArbitrator {
    uint256 public cost = 0.01 ether;
    uint256 public nextId; // first dispute id is 0, like a fresh arbitrator
    uint256 public lastChoices;
    bytes public lastExtraData;
    uint256 public received;

    function setCost(uint256 c) external {
        cost = c;
    }

    function arbitrationCost(bytes calldata extraData) external view returns (uint256) {
        return extraData.length == 0 ? cost : cost * 2;
    }

    function createDispute(uint256 choices, bytes calldata extraData) external payable returns (uint256 id) {
        uint256 c = extraData.length == 0 ? cost : cost * 2;
        require(msg.value >= c, "fee");
        received += msg.value;
        lastChoices = choices;
        lastExtraData = extraData;
        id = nextId++;
    }

    function giveRuling(IArbitrableV2 arbitrable, uint256 id, uint256 ruling) external {
        arbitrable.rule(id, ruling);
    }
}

/// USDC/USDT-style blacklist: transfers to or from a blocked address revert.
contract BlacklistToken is MockToken {
    mapping(address => bool) public blocked;

    constructor() MockToken("BUSD", 6, 0) {}

    function setBlocked(address a, bool b) external {
        blocked[a] = b;
    }

    function transfer(address to, uint256 amount) external override returns (bool) {
        require(!blocked[to] && !blocked[msg.sender], "blacklisted");
        _move(msg.sender, to, amount);
        return true;
    }
}
