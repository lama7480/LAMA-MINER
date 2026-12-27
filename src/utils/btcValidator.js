
import {
  validate,
  getAddressInfo
} from 'bitcoin-address-validation';

export function validateBtcAddress(address) {
  if (typeof address !== 'string') {
    return { valid: false, reason: 'Invalid address' };
  }

  const value = address.trim();

  if (!value || value.length > 90) {
    return { valid: false, reason: 'Invalid address length' };
  }

  try {
    if (!validate(value, 'mainnet')) {
      return {
        valid: false,
        reason: 'Invalid Bitcoin mainnet address'
      };
    }

    const info = getAddressInfo(value);

    if (info.network !== 'mainnet' || info.type === 'unknown') {
      return {
        valid: false,
        reason: 'Unsupported Bitcoin address'
      };
    }

    const types = {
      p2pkh: 'legacy',
      p2sh: 'p2sh',
      p2wpkh: 'segwit',
      p2wsh: 'segwit',
      p2tr: 'taproot'
    };

    return {
      valid: true,
      type: types[info.type],
      network: 'mainnet'
    };
  } catch {
    return {
      valid: false,
      reason: 'Invalid Bitcoin address'
    };
  }
}

export default validateBtcAddress;
