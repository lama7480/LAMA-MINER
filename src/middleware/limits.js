
import rateLimit from 'express-rate-limit';

const commonOptions = {
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  handler: (req, res) => {
    res.status(429).json({
      error: 'Too many requests. Please try again later.'
    });
  }
};

export const authLimiter = rateLimit({
  ...commonOptions,
  windowMs: 15 * 60 * 1000,
  max: 25
});

export const actionLimiter = rateLimit({
  ...commonOptions,
  windowMs: 60 * 1000,
  max: 35
});

export const withdrawLimiter = rateLimit({
  ...commonOptions,
  windowMs: 15 * 60 * 1000,
  max: 5
});
