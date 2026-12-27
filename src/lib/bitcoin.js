import { validate, getAddressInfo } from 'bitcoin-address-validation';

export const SUPPORTED_WALLETS = [
  'Trust Wallet',
  'Binance Wallet',
  'Coinbase Wallet',
  'Exodus',
  'Electrum',
  'Ledger',
  'Trezor',
  'Atomic Wallet',
  'OKX Wallet',
  'MetaMask',
  'Crypto.com Wallet',
  'Phantom Wallet',
  'Blockchain.com Wallet',
  'Bitget Wallet'
];

const RECOGNIZED_TYPES = new Set([
  'p2pkh',
  'p2sh',
  'p2wpkh',
  'p2wsh',
  'p2tr'
]);

export function validateMainnetBtcAddress(address) {
  if (typeof address !== 'string') {
    return { valid: false, reason: 'Address must be a string' };
  }

  const trimmed = address.trim();

  if (!trimmed || trimmed.length < 26 || trimmed.length > 90) {
    return { valid: false, reason: 'Invalid Bitcoin address length' };
  }

  if (!validate(trimmed, 'mainnet')) {
    return { valid: false, reason: 'Invalid Bitcoin Mainnet address' };
  }

  let info;

  try {
    info = getAddressInfo(trimmed);
  } catch {
    return { valid: false, reason: 'Unable to parse Bitcoin address' };
  }

  if (!info || info.network !== 'mainnet' || !RECOGNIZED_TYPES.has(info.type)) {
    return {
      valid: false,
      reason: 'Unsupported or non-mainnet Bitcoin address type'
    };
  }

  return {
    valid: true,
    address: trimmed,
    addressType: info.type
  };
}
