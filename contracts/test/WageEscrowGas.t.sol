// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {WageEscrowBase} from "./WageEscrow.t.sol";

/// One typical call per path, for `forge test --isolate --gas-report --match-contract Gas`.
/// Party balances are pre-seeded so token transfers hit warm-ish, nonzero balance slots like real
/// USDC holders; every job uses a nonzero ref and a 20-byte description.
contract WageEscrowGasTest is WageEscrowBase {
    function setUp() public override {
        super.setUp();
        usdc.mint(provider, 1);
        usdc.mint(treasury, 1);
        usdc.mint(evaluator, 1);
        usdc.mint(address(esc), 1);
    }

    function _job() internal returns (uint256) {
        return _openRef(address(0), keccak256(abi.encode(esc.jobCounter())));
    }

    function test_gas_openJob() public {
        _job();
    }

    function test_gas_submit() public {
        uint256 id = _job();
        _submit(id);
    }

    function test_gas_complete() public {
        uint256 id = _job();
        _submit(id);
        vm.prank(client);
        esc.complete(id, "ok", "");
    }

    function test_gas_releasePartial() public {
        uint256 id = _job();
        vm.prank(client);
        esc.release(id, 10e6);
    }

    function test_gas_claim() public {
        uint256 id = _job();
        _submit(id);
        vm.warp(block.timestamp + WINDOW);
        esc.claim(id);
    }

    function test_gas_disputeResolve() public {
        uint256 id = _job();
        _submit(id);
        _dispute(id);
        vm.prank(arbiter);
        esc.resolve(id, 5_000, "split");
    }

    function test_gas_withdraw() public {
        uint256 id = _job();
        vm.prank(provider);
        esc.withdraw(id);
    }

    function test_gas_claimRefund() public {
        uint256 id = _job();
        vm.warp(esc.getJob(id).expiredAt);
        esc.claimRefund(id);
    }
}
