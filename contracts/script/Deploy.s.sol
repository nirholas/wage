// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {Script, console2} from "forge-std/Script.sol";
import {WageEscrow} from "../src/WageEscrow.sol";
import {WageKlerosArbiter, IArbitratorV2} from "../src/WageKlerosArbiter.sol";

/// Deploys WageEscrow v2 through the standard CREATE2 deployer (0x4e59b448...) so the address is
/// the same on every chain as long as the deployer and constructor arguments are the same.
///
/// The deployer starts as owner so it can allow this chain's tokens (and set the Kleros arbiter),
/// then hands ownership to FINAL_OWNER (two-step: FINAL_OWNER must call acceptOwnership() on each
/// contract).
///
/// Env: ARBITER, TREASURY, FEE_BPS, TOKENS (comma-separated addresses for this chain),
///      FINAL_OWNER (optional), SALT (optional bytes32).
/// Optional Kleros arbiter (Arbitrum KlerosCore: 0x991d2df165670b9cac3B022f4B68D65b664222ea):
///      KLEROS_ARBITRATOR, KLEROS_EXTRA_DATA (hex bytes), KLEROS_TEMPLATE_ID, OPERATOR.
///      When set, WageKlerosArbiter is deployed (CREATE2, same SALT) and becomes the escrow arbiter;
///      ARBITER is still a constructor argument (it fixes the escrow address) and is replaced.
///
///   forge script script/Deploy.s.sol --rpc-url base --broadcast --private-key $DEPLOYER_KEY
contract Deploy is Script {
    function run() external returns (WageEscrow esc, WageKlerosArbiter kleros) {
        address arbiter = vm.envAddress("ARBITER");
        address treasury = vm.envAddress("TREASURY");
        uint256 feeBps = vm.envUint("FEE_BPS");
        address[] memory tokens = vm.envAddress("TOKENS", ",");
        address finalOwner = vm.envOr("FINAL_OWNER", address(0));
        bytes32 salt = vm.envOr("SALT", bytes32(uint256(0x77616765))); // "wage"
        address klerosArbitrator = vm.envOr("KLEROS_ARBITRATOR", address(0));

        vm.startBroadcast();
        address deployer = msg.sender;
        esc = new WageEscrow{salt: salt}(deployer, arbiter, treasury, feeBps);
        for (uint256 i; i < tokens.length; i++) {
            esc.setPaymentTokenAllowed(tokens[i], true);
        }

        if (klerosArbitrator != address(0)) {
            bytes memory extraData = vm.envOr("KLEROS_EXTRA_DATA", bytes(""));
            uint256 templateId = vm.envOr("KLEROS_TEMPLATE_ID", uint256(0));
            address operator = vm.envAddress("OPERATOR");
            kleros = new WageKlerosArbiter{salt: salt}(
                esc, IArbitratorV2(klerosArbitrator), extraData, templateId, operator, deployer
            );
            esc.setArbiter(address(kleros));
            if (finalOwner != address(0) && finalOwner != deployer) {
                kleros.transferOwnership(finalOwner);
            }
        }

        if (finalOwner != address(0) && finalOwner != deployer) {
            esc.transferOwnership(finalOwner);
        }
        vm.stopBroadcast();

        console2.log("WageEscrow", address(esc));
        if (address(kleros) != address(0)) console2.log("WageKlerosArbiter", address(kleros));
        console2.log("chainId", block.chainid);
    }
}
