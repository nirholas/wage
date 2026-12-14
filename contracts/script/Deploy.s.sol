// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {Script, console2} from "forge-std/Script.sol";
import {WageEscrow} from "../src/WageEscrow.sol";

/// Deploys WageEscrow through the standard CREATE2 deployer (0x4e59b448...) so the address is
/// the same on every chain as long as the constructor arguments are the same.
///
/// The deployer starts as owner so it can allow this chain's tokens, then hands ownership to
/// FINAL_OWNER (two-step: FINAL_OWNER must call acceptOwnership()).
///
/// Env: ARBITER, TREASURY, FEE_BPS, TOKENS (comma-separated addresses for this chain),
///      FINAL_OWNER (optional), SALT (optional bytes32).
///
///   forge script script/Deploy.s.sol --rpc-url base --broadcast --private-key $DEPLOYER_KEY
contract Deploy is Script {
    function run() external {
        address arbiter = vm.envAddress("ARBITER");
        address treasury = vm.envAddress("TREASURY");
        uint16 feeBps = uint16(vm.envUint("FEE_BPS"));
        address[] memory tokens = vm.envAddress("TOKENS", ",");
        address finalOwner = vm.envOr("FINAL_OWNER", address(0));
        bytes32 salt = vm.envOr("SALT", bytes32(uint256(0x77616765))); // "wage"

        vm.startBroadcast();
        address deployer = msg.sender;
        WageEscrow esc = new WageEscrow{salt: salt}(deployer, arbiter, treasury, feeBps);
        for (uint256 i; i < tokens.length; i++) {
            esc.setTokenAllowed(tokens[i], true);
        }
        if (finalOwner != address(0) && finalOwner != deployer) {
            esc.transferOwnership(finalOwner);
        }
        vm.stopBroadcast();

        console2.log("WageEscrow", address(esc));
        console2.log("chainId", block.chainid);
    }
}
