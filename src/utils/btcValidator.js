import { isAddress, getAddress } from 'ethers';

export function validateBtcAddress(address) {
  if (typeof address !== 'string') {
    return { valid: false, reason: 'Invalid address' };
  }

  const value = address.trim();

  if (!value || value.length > 90) {
    return { valid: false, reason: 'Invalid address length' };
  }

  // Bitcoin Legacy
  if (/^[1][a-km-zA-HJ-NP-Z1-9]{25,34}$/.test(value)) {
    return { valid: true, type: 'legacy' };
  }

  // Bitcoin SegWit
  if (/^bc1q[a-z0-9]{38,58}$/.test(value)) {
    return { valid: true, type: 'segwit' };
  }

  // Bitcoin Taproot
  if (/^bc1p[a-z0-9]{58}$/.test(value)) {
    return { valid: true, type: 'taproot' };
  }

  return {
    valid: false,
    reason: 'Invalid Bitcoin mainnet address'
  };
}

export default validateBtcAddress;
