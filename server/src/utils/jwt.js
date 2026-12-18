import jwt from 'jsonwebtoken';
import { env } from '../config/env.js';

export const DEFAULT_REFRESH_SECONDS = 8 * 3600;

const DURATION_UNITS = {
  s: 1,
  m: 60,
  h: 3600,
  d: 86400,
};

export const parseDurationToSeconds = (value, fallbackSeconds = DEFAULT_REFRESH_SECONDS) => {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return Math.floor(value);
  }

  if (typeof value !== 'string') return fallbackSeconds;

  const match = value.trim().match(/^(\d+)\s*([smhd])?$/i);
  if (!match) return fallbackSeconds;

  const amount = parseInt(match[1], 10);
  if (amount <= 0) return fallbackSeconds;

  const unit = (match[2] || 's').toLowerCase();
  return amount * DURATION_UNITS[unit];
};

export const getRefreshDurationSeconds = () =>
  parseDurationToSeconds(env.JWT_REFRESH_EXPIRES_IN, DEFAULT_REFRESH_SECONDS);

/**
 * RN-AUTH-07: el token de refresco lleva `ss` (inicio de sesión en segundos epoch) y su
 * vencimiento es absoluto respecto a `ss`, de modo que renovar nunca extiende la jornada.
 */
export const generateTokens = (payload, { sessionStart, refreshExpiresInSeconds } = {}) => {
  const nowSeconds = Math.floor(Date.now() / 1000);
  const ss = sessionStart ?? nowSeconds;
  const remainingSeconds =
    refreshExpiresInSeconds ?? ss + getRefreshDurationSeconds() - nowSeconds;

  const accessToken = jwt.sign(payload, env.JWT_SECRET, { expiresIn: env.JWT_EXPIRES_IN });
  const refreshToken = jwt.sign({ ...payload, ss }, env.JWT_REFRESH_SECRET, {
    expiresIn: remainingSeconds,
  });

  return {
    accessToken,
    refreshToken,
    sessionStart: ss,
    refreshExpiresInMs: remainingSeconds * 1000,
  };
};

export const verifyAccessToken = (token) => jwt.verify(token, env.JWT_SECRET);
export const verifyRefreshToken = (token) => jwt.verify(token, env.JWT_REFRESH_SECRET);
