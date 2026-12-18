import bcrypt from 'bcryptjs';
import { jest } from '@jest/globals';
import { loginLimiter, LOGIN_LIMITER_CONFIG } from '../../src/services/loginLimiter.service.js';
import { authService } from '../../src/services/auth.service.js';
import { userRepository } from '../../src/repositories/user.repository.js';

describe('loginLimiter y bloqueo en authService.login (RN-AUTH-06)', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-01-01T09:00:00.000Z'));
    loginLimiter.__resetAll();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it('bloquea tras 5 intentos fallidos desde el mismo origen y correo', () => {
    for (let i = 0; i < LOGIN_LIMITER_CONFIG.MAX_ATTEMPTS - 1; i += 1) {
      loginLimiter.registerFailure('190.0.0.10', 'admin@sena.edu.co');
      expect(loginLimiter.isBlocked('190.0.0.10', 'admin@sena.edu.co')).toBe(false);
    }

    loginLimiter.registerFailure('190.0.0.10', 'admin@sena.edu.co');
    expect(loginLimiter.isBlocked('190.0.0.10', 'admin@sena.edu.co')).toBe(true);
  });

  it('permite intentar de nuevo una vez transcurridos los 15 minutos de ventana', () => {
    for (let i = 0; i < LOGIN_LIMITER_CONFIG.MAX_ATTEMPTS; i += 1) {
      loginLimiter.registerFailure('190.0.0.10', 'admin@sena.edu.co');
    }
    expect(loginLimiter.isBlocked('190.0.0.10', 'admin@sena.edu.co')).toBe(true);

    jest.advanceTimersByTime(LOGIN_LIMITER_CONFIG.WINDOW_MS - 1);
    expect(loginLimiter.isBlocked('190.0.0.10', 'admin@sena.edu.co')).toBe(true);

    jest.advanceTimersByTime(1);
    expect(loginLimiter.isBlocked('190.0.0.10', 'admin@sena.edu.co')).toBe(false);
  });

  it('no bloquea la misma cuenta desde otro origen (IP distinta)', () => {
    for (let i = 0; i < LOGIN_LIMITER_CONFIG.MAX_ATTEMPTS; i += 1) {
      loginLimiter.registerFailure('190.0.0.10', 'admin@sena.edu.co');
    }

    expect(loginLimiter.isBlocked('190.0.0.10', 'admin@sena.edu.co')).toBe(true);
    expect(loginLimiter.isBlocked('190.0.0.20', 'admin@sena.edu.co')).toBe(false);
  });

  it('no bloquea si 5 fallos están separados más de 15 minutos entre sí', () => {
    for (let i = 0; i < LOGIN_LIMITER_CONFIG.MAX_ATTEMPTS; i += 1) {
      loginLimiter.registerFailure('190.0.0.30', 'cmendoza@sena.edu.co');
      expect(loginLimiter.isBlocked('190.0.0.30', 'cmendoza@sena.edu.co')).toBe(false);
      jest.advanceTimersByTime(LOGIN_LIMITER_CONFIG.WINDOW_MS + 1000);
    }

    expect(loginLimiter.isBlocked('190.0.0.30', 'cmendoza@sena.edu.co')).toBe(false);
  });

  it('no distingue mayúsculas ni espacios extremos en el correo', () => {
    loginLimiter.registerFailure('190.0.0.10', 'ADMIN@SENA.EDU.CO');
    loginLimiter.registerFailure('190.0.0.10', '  admin@sena.edu.co  ');
    loginLimiter.registerFailure('190.0.0.10', 'Admin@Sena.Edu.Co');
    loginLimiter.registerFailure('190.0.0.10', 'admin@sena.edu.co');
    loginLimiter.registerFailure('190.0.0.10', 'ADMIN@sena.edu.co');

    expect(loginLimiter.isBlocked('190.0.0.10', 'admin@sena.edu.co')).toBe(true);
  });

  it('limpia el contador del par IP+correo tras reset()', () => {
    for (let i = 0; i < 4; i += 1) {
      loginLimiter.registerFailure('190.0.0.10', 'admin@sena.edu.co');
    }
    loginLimiter.reset('190.0.0.10', 'ADMIN@SENA.EDU.CO');
    loginLimiter.registerFailure('190.0.0.10', 'admin@sena.edu.co');

    expect(loginLimiter.isBlocked('190.0.0.10', 'admin@sena.edu.co')).toBe(false);
  });

  it('rechaza con 429 neutro sin consultar la base ni verificar contraseña cuando está bloqueado y resetea al iniciar sesión', async () => {
    const passwordHash = await bcrypt.hash('AdminSENA2024', 4);
    const activeUser = {
      id: 1,
      email: 'admin@sena.edu.co',
      passwordHash,
      fullName: 'Admin Test',
      role: 'ADMIN',
      shift: null,
      imageUrl: null,
      phone: null,
      document: null,
      isActive: true,
      lastLoginAt: null,
      sessionVersion: 0,
    };

    const findSpy = jest
      .spyOn(userRepository, 'findByEmailWithPassword')
      .mockResolvedValue(activeUser);
    const updateSpy = jest.spyOn(userRepository, 'updateLastLogin').mockResolvedValue(activeUser);
    const compareSpy = jest.spyOn(bcrypt, 'compare');

    // 4 fallos + 1 éxito deben limpiar el contador
    for (let i = 0; i < 4; i += 1) {
      await expect(
        authService.login({ email: 'admin@sena.edu.co', password: 'mal' }, '190.0.0.50')
      ).rejects.toMatchObject({ statusCode: 401, code: 'INVALID_CREDENTIALS' });
    }
    const ok = await authService.login(
      { email: 'ADMIN@SENA.EDU.CO', password: 'AdminSENA2024' },
      '190.0.0.50'
    );
    expect(ok.accessToken).toBeTruthy();
    expect(updateSpy).toHaveBeenCalledTimes(1);

    // 5 fallos contra cuenta existente y 5 contra inexistente producen exactamente el mismo 429
    for (let i = 0; i < 5; i += 1) {
      await expect(
        authService.login({ email: 'admin@sena.edu.co', password: 'mal' }, '190.0.0.50')
      ).rejects.toMatchObject({ statusCode: 401, code: 'INVALID_CREDENTIALS' });
    }

    findSpy.mockClear();
    compareSpy.mockClear();
    let errorExistente;
    try {
      await authService.login(
        { email: 'admin@sena.edu.co', password: 'AdminSENA2024' },
        '190.0.0.50'
      );
    } catch (error) {
      errorExistente = error;
    }
    expect(errorExistente).toMatchObject({ statusCode: 429, code: 'TOO_MANY_REQUESTS' });
    expect(findSpy).not.toHaveBeenCalled();
    expect(compareSpy).not.toHaveBeenCalled();

    findSpy.mockResolvedValue(null);
    for (let i = 0; i < 5; i += 1) {
      await expect(
        authService.login({ email: 'no.existe@sena.edu.co', password: 'mal' }, '190.0.0.60')
      ).rejects.toMatchObject({ statusCode: 401, code: 'INVALID_CREDENTIALS' });
    }

    let errorInexistente;
    try {
      await authService.login({ email: 'no.existe@sena.edu.co', password: 'mal' }, '190.0.0.60');
    } catch (error) {
      errorInexistente = error;
    }
    expect(errorInexistente.statusCode).toBe(errorExistente.statusCode);
    expect(errorInexistente.code).toBe(errorExistente.code);
    expect(errorInexistente.message).toBe(errorExistente.message);
  });
});
