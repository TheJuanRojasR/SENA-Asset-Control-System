import jwt from 'jsonwebtoken';
import { jest } from '@jest/globals';
import { env } from '../../src/config/env.js';
import {
  DEFAULT_REFRESH_SECONDS,
  generateTokens,
  parseDurationToSeconds,
} from '../../src/utils/jwt.js';
import { authService } from '../../src/services/auth.service.js';
import { userRepository } from '../../src/repositories/user.repository.js';

const mockUser = {
  id: 1,
  email: 'admin@sena.edu.co',
  fullName: 'Admin Test',
  role: 'ADMIN',
  shift: null,
  imageUrl: null,
  phone: null,
  document: null,
  isActive: true,
  lastLoginAt: null,
  sessionVersion: 2,
};

describe('Sesión absoluta de 8 horas (RN-AUTH-07)', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-01-01T08:00:00.000Z'));
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it('parseDurationToSeconds interpreta duraciones estándar y usa fallback ante valores inválidos', () => {
    expect(parseDurationToSeconds('8h')).toBe(8 * 3600);
    expect(parseDurationToSeconds('15m')).toBe(15 * 60);
    expect(parseDurationToSeconds('45s')).toBe(45);
    expect(parseDurationToSeconds('1d')).toBe(86400);
    expect(parseDurationToSeconds('120')).toBe(120);
    expect(parseDurationToSeconds(600)).toBe(600);
    expect(parseDurationToSeconds('invalido')).toBe(DEFAULT_REFRESH_SECONDS);
    expect(parseDurationToSeconds('')).toBe(DEFAULT_REFRESH_SECONDS);
    expect(parseDurationToSeconds(0)).toBe(DEFAULT_REFRESH_SECONDS);
  });

  it('genera el refresh token con ss y vencimiento absoluto a 8 horas y acceso de 15 minutos', () => {
    const startSeconds = Math.floor(Date.now() / 1000);
    const tokens = generateTokens({
      userId: mockUser.id,
      email: mockUser.email,
      role: mockUser.role,
      fullName: mockUser.fullName,
      sv: mockUser.sessionVersion,
    });

    const decodedAccess = jwt.verify(tokens.accessToken, env.JWT_SECRET);
    const decodedRefresh = jwt.verify(tokens.refreshToken, env.JWT_REFRESH_SECRET);

    expect(decodedAccess.exp - decodedAccess.iat).toBe(15 * 60);
    expect(decodedRefresh.ss).toBe(startSeconds);
    expect(decodedRefresh.exp).toBe(startSeconds + 8 * 3600);
    expect(tokens.sessionStart).toBe(startSeconds);
    expect(tokens.refreshExpiresInMs).toBe(8 * 3600 * 1000);
  });

  it('renueva dentro de la jornada manteniendo ss y exp fijos, y reduce el maxAge restante', async () => {
    jest.spyOn(userRepository, 'findAuthSession').mockResolvedValue(mockUser);

    const loginTime = Math.floor(Date.now() / 1000);
    const initial = generateTokens({
      userId: mockUser.id,
      email: mockUser.email,
      role: mockUser.role,
      fullName: mockUser.fullName,
      sv: mockUser.sessionVersion,
    });

    // +1 hora
    jest.setSystemTime(new Date('2026-01-01T09:00:00.000Z'));
    const r1 = await authService.refresh(initial.refreshToken);
    const d1 = jwt.verify(r1.refreshToken, env.JWT_REFRESH_SECRET);
    expect(d1.ss).toBe(loginTime);
    expect(d1.exp).toBe(loginTime + 8 * 3600);
    expect(r1.refreshExpiresInMs).toBe(7 * 3600 * 1000);

    // +4 horas
    jest.setSystemTime(new Date('2026-01-01T12:00:00.000Z'));
    const r2 = await authService.refresh(r1.refreshToken);
    const d2 = jwt.verify(r2.refreshToken, env.JWT_REFRESH_SECRET);
    expect(d2.ss).toBe(loginTime);
    expect(d2.exp).toBe(loginTime + 8 * 3600);
    expect(r2.refreshExpiresInMs).toBe(4 * 3600 * 1000);

    // +7 horas
    jest.setSystemTime(new Date('2026-01-01T15:00:00.000Z'));
    const r3 = await authService.refresh(r2.refreshToken);
    const d3 = jwt.verify(r3.refreshToken, env.JWT_REFRESH_SECRET);
    expect(d3.ss).toBe(loginTime);
    expect(d3.exp).toBe(loginTime + 8 * 3600);
    expect(r3.refreshExpiresInMs).toBe(1 * 3600 * 1000);

    // +8 horas y 1 minuto -> rechazado con 401
    jest.setSystemTime(new Date('2026-01-01T16:01:00.000Z'));
    await expect(authService.refresh(r3.refreshToken)).rejects.toMatchObject({
      statusCode: 401,
      code: 'INVALID_TOKEN',
    });
  });

  it('usa iat como fallback cuando el refresh token no trae ss y rechaza si ya superó 8 horas', async () => {
    jest.spyOn(userRepository, 'findAuthSession').mockResolvedValue(mockUser);

    const loginTime = Math.floor(Date.now() / 1000);
    const legacyToken = jwt.sign(
      {
        userId: mockUser.id,
        email: mockUser.email,
        role: mockUser.role,
        fullName: mockUser.fullName,
        sv: mockUser.sessionVersion,
      },
      env.JWT_REFRESH_SECRET,
      { expiresIn: '7d' }
    );

    // Dentro de las 8 h: conserva `iat` como `ss` y recorta exp al límite absoluto.
    jest.setSystemTime(new Date('2026-01-01T10:00:00.000Z'));
    const renewed = await authService.refresh(legacyToken);
    const decoded = jwt.verify(renewed.refreshToken, env.JWT_REFRESH_SECRET);
    expect(decoded.ss).toBe(loginTime);
    expect(decoded.exp).toBe(loginTime + 8 * 3600);
    expect(renewed.refreshExpiresInMs).toBe(6 * 3600 * 1000);

    // Pasadas las 8 h aunque el token heredado tenga `exp` de 7 días: se rechaza con 401.
    jest.setSystemTime(new Date('2026-01-01T16:00:00.000Z'));
    await expect(authService.refresh(legacyToken)).rejects.toMatchObject({
      statusCode: 401,
      code: 'INVALID_TOKEN',
    });
  });

  it('conserva la validación de sessionVersion (sv) y cuenta inactiva en /refresh', async () => {
    const initial = generateTokens({
      userId: mockUser.id,
      email: mockUser.email,
      role: mockUser.role,
      fullName: mockUser.fullName,
      sv: 1,
    });

    const spy = jest.spyOn(userRepository, 'findAuthSession').mockResolvedValue(mockUser);
    await expect(authService.refresh(initial.refreshToken)).rejects.toMatchObject({
      statusCode: 401,
      code: 'INVALID_TOKEN',
    });

    spy.mockResolvedValue({ ...mockUser, isActive: false, sessionVersion: 1 });
    await expect(authService.refresh(initial.refreshToken)).rejects.toMatchObject({
      statusCode: 401,
      code: 'USER_INVALID',
    });
  });
});
