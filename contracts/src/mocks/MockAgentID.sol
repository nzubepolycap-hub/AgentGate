// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ERC721} from "@openzeppelin/contracts/token/ERC721/ERC721.sol";
import {ERC721Enumerable} from "@openzeppelin/contracts/token/ERC721/extensions/ERC721Enumerable.sol";

/// @title MockAgentID
/// @notice TEST/DEV ONLY stand-in for Binance's Agent ID ERC-721 collection. The real
///         collection's address and name-resolution mechanism are unverified, so AgentGate
///         treats identity as "owns >= 1 token in a configured ERC-721 collection" and this
///         mock lets us exercise that path on a local chain / BSC testnet.
/// @dev Permissionless minting is intentional for a mock. NEVER point production at it.
contract MockAgentID is ERC721Enumerable {
    mapping(uint256 tokenId => string) private _nameOf;
    mapping(bytes32 nameHash => uint256 tokenId) private _tokenOfName;
    uint256 private _nextId = 1;

    error InvalidName();
    error NameTaken();

    event NameClaimed(uint256 indexed tokenId, address indexed owner, string name);

    constructor() ERC721("Agent ID (mock)", "AGENTID") {}

    /// @notice Claim `<name>.ai`. Names are 2..32 chars of [a-z0-9-], not starting/ending in '-'.
    function claim(string calldata name) external returns (uint256 tokenId) {
        if (!_validName(bytes(name))) revert InvalidName();
        bytes32 h = keccak256(bytes(name));
        if (_tokenOfName[h] != 0) revert NameTaken();
        tokenId = _nextId++;
        _tokenOfName[h] = tokenId;
        _nameOf[tokenId] = name;
        _safeMint(msg.sender, tokenId);
        emit NameClaimed(tokenId, msg.sender, name);
    }

    function nameOf(uint256 tokenId) external view returns (string memory) {
        _requireOwned(tokenId);
        return _nameOf[tokenId];
    }

    /// @return tokenId 0 if the name is unclaimed (token ids start at 1).
    function tokenOfName(string calldata name) external view returns (uint256) {
        return _tokenOfName[keccak256(bytes(name))];
    }

    function _validName(bytes calldata b) private pure returns (bool) {
        uint256 len = b.length;
        if (len < 2 || len > 32) return false;
        if (b[0] == 0x2d || b[len - 1] == 0x2d) return false;
        for (uint256 i; i < len; ++i) {
            bytes1 c = b[i];
            bool ok = (c >= 0x61 && c <= 0x7a) || (c >= 0x30 && c <= 0x39) || c == 0x2d;
            if (!ok) return false;
        }
        return true;
    }
}
