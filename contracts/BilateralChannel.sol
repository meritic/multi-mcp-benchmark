// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import "@openzeppelin/contracts/utils/cryptography/EIP712.sol";





contract BilateralChannel is EIP712 {
    IERC20 public immutable usdc;

    bytes32 private constant VOUCHER_TYPEHASH =
        keccak256("ChannelVoucher(bytes32 channelId,uint256 cumulativeAmount,uint256 nonce)");

    struct Channel {
        address payer;
        address vendor;
        uint256 deposit;
        uint256 settled;
        uint256 expiresAt;
        bool closed;
    }

    mapping(bytes32 => Channel) public channels;
    uint256 private _seq;

    event ChannelOpened(bytes32 indexed channelId, address indexed payer, address indexed vendor, uint256 deposit);
    event ChannelClosed(bytes32 indexed channelId, uint256 paidToVendor, uint256 refundedToPayer);

    constructor(address usdc_) EIP712("MeriticBenchChannel", "1") {
        usdc = IERC20(usdc_);
    }

    function openChannel(address vendor_, uint256 deposit_, uint256 ttlSeconds_) external returns (bytes32 channelId) {
        require(vendor_ != address(0) && deposit_ > 0, "Bad channel args");
        require(usdc.transferFrom(msg.sender, address(this), deposit_), "USDC pull failed");
        channelId = keccak256(abi.encodePacked(msg.sender, vendor_, block.chainid, ++_seq));
        channels[channelId] = Channel({
            payer: msg.sender,
            vendor: vendor_,
            deposit: deposit_,
            settled: 0,
            expiresAt: block.timestamp + ttlSeconds_,
            closed: false
        });
        emit ChannelOpened(channelId, msg.sender, vendor_, deposit_);
    }

    function closeChannel(
        bytes32 channelId_,
        uint256 cumulativeAmount_,
        uint256 nonce_,
        bytes calldata signature_
    ) external {
        Channel storage ch = channels[channelId_];
        require(!ch.closed && ch.payer != address(0), "Invalid channel");
        require(msg.sender == ch.vendor || msg.sender == ch.payer, "Not participant");
        require(cumulativeAmount_ <= ch.deposit, "Exceeds deposit");

        bytes32 digest = _hashTypedDataV4(
            keccak256(abi.encode(VOUCHER_TYPEHASH, channelId_, cumulativeAmount_, nonce_))
        );
        require(ECDSA.recover(digest, signature_) == ch.payer, "Bad voucher signature");

        ch.closed = true;
        ch.settled = cumulativeAmount_;
        uint256 refund = ch.deposit - cumulativeAmount_;
        if (cumulativeAmount_ > 0) require(usdc.transfer(ch.vendor, cumulativeAmount_), "Vendor payout fail");
        if (refund > 0) require(usdc.transfer(ch.payer, refund), "Refund fail");
        emit ChannelClosed(channelId_, cumulativeAmount_, refund);
    }
}