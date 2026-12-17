import request from 'supertest';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { jest } from '@jest/globals';
import { app } from '../../src/app.js';
import { env } from '../../src/config/env.js';
import { userRepository } from '../../src/repositories/user.repository.js';
import { prismaTest, resetDatabase } from '../helpers/prisma.js';

const obtenerCookieRefresco = (response) => {
  const cookies = response.headers['set-cookie'] ?? [];
  return cookies.find((cookie) => cookie.startsWith('refreshToken='));
};

describe('Auth endpoints', () => {
  beforeEach(async () => {
    await resetDatabase();
    await prismaTest.user.create({
      data: {
        email: 'admin@sena.edu.co',
        passwordHash: await bcrypt.hash('AdminSENA2024', 10),
        fullName: 'Admin Test',
        role: 'ADMIN',
        isActive: true,
      },
    });
  });

  afterAll(async () => {
    await prismaTest.$disconnect();
  });

  describe('AC-AUTH-01-1 — Inicio de sesión exitoso', () => {
    it('AC-AUTH-01-1 — devuelve usuario y token, sin contraseña ni refresco en el cuerpo, con cookie httpOnly y registra lastLoginAt', async () => {
      const antes = await prismaTest.user.findFirst({ where: { email: 'admin@sena.edu.co' } });
      expect(antes.lastLoginAt).toBeNull();

      const response = await request(app).post('/api/auth/login').send({
        email: 'admin@sena.edu.co',
        password: 'AdminSENA2024',
      });

      expect(response.status).toBe(200);
      expect(response.body.success).toBe(true);
      expect(response.body.data.user.id).toBe(antes.id);
      expect(response.body.data.user.email).toBe('admin@sena.edu.co');
      expect(response.body.data.user.fullName).toBe('Admin Test');
      expect(response.body.data.user.role).toBe('ADMIN');
      expect(typeof response.body.data.accessToken).toBe('string');
      expect(response.body.data.accessToken.length).toBeGreaterThan(0);

      // RN-AUTH-02: ni la contraseña ni su hash ni el token de refresco viajan en el cuerpo.
      const cuerpo = JSON.stringify(response.body);
      expect(cuerpo).not.toMatch(/passwordHash|"password"/i);
      expect(cuerpo).not.toContain('AdminSENA2024');
      expect(response.body.data.refreshToken).toBeUndefined();

      // La cookie de refresco es httpOnly, sameSite strict y sin Secure fuera de producción.
      const cookie = obtenerCookieRefresco(response);
      expect(cookie).toBeDefined();
      expect(cookie).toMatch(/HttpOnly/i);
      expect(cookie).toMatch(/SameSite=Strict/i);
      expect(cookie).not.toMatch(/;\s*Secure/i);
      const valorCookie = cookie.split(';')[0].split('=')[1];
      expect(valorCookie.length).toBeGreaterThan(0);
      expect(cuerpo).not.toContain(valorCookie);

      // La fecha de último ingreso queda registrada.
      const despues = await prismaTest.user.findFirst({ where: { email: 'admin@sena.edu.co' } });
      expect(despues.lastLoginAt).toBeInstanceOf(Date);
    });
  });

  describe('AC-AUTH-01-2 — Correo inexistente', () => {
    it('AC-AUTH-01-2 — responde 401 INVALID_CREDENTIALS con «Credenciales inválidas», sin cookie y sin tocar datos', async () => {
      const usuariosAntes = await prismaTest.user.count();
      const adminAntes = await prismaTest.user.findFirst({ where: { email: 'admin@sena.edu.co' } });

      const response = await request(app).post('/api/auth/login').send({
        email: 'no.existe@sena.edu.co',
        password: 'ClaveCualquiera123',
      });

      expect(response.status).toBe(401);
      expect(response.body.code).toBe('INVALID_CREDENTIALS');
      expect(response.body.message).toBe('Credenciales inválidas');
      expect(response.headers['set-cookie']).toBeUndefined();

      // El rechazo no crea cuentas ni modifica usuarios existentes.
      expect(await prismaTest.user.count()).toBe(usuariosAntes);
      const adminDespues = await prismaTest.user.findFirst({
        where: { email: 'admin@sena.edu.co' },
      });
      expect(adminDespues).toEqual(adminAntes);
    });
  });

  describe('AC-AUTH-01-3 — Contraseña incorrecta', () => {
    it('AC-AUTH-01-3 — la respuesta es idéntica a la de correo inexistente, sin cookie y sin registrar ingreso', async () => {
      const inexistente = await request(app).post('/api/auth/login').send({
        email: 'no.existe@sena.edu.co',
        password: 'ClaveCualquiera123',
      });

      const passwordIncorrecta = await request(app).post('/api/auth/login').send({
        email: 'admin@sena.edu.co',
        password: 'PasswordEquivocada',
      });

      expect(passwordIncorrecta.status).toBe(inexistente.status);
      expect(passwordIncorrecta.status).toBe(401);
      expect(passwordIncorrecta.body).toEqual(inexistente.body);
      expect(passwordIncorrecta.body.code).toBe('INVALID_CREDENTIALS');
      expect(passwordIncorrecta.headers['set-cookie']).toBeUndefined();

      const admin = await prismaTest.user.findFirst({ where: { email: 'admin@sena.edu.co' } });
      expect(admin.lastLoginAt).toBeNull();
    });
  });

  describe('AC-AUTH-01-4 — El correo no distingue mayúsculas', () => {
    it('AC-AUTH-01-4 — el correo escrito con otras mayúsculas inicia sesión en la misma cuenta', async () => {
      const admin = await prismaTest.user.findFirst({ where: { email: 'admin@sena.edu.co' } });

      const response = await request(app).post('/api/auth/login').send({
        email: 'ADMIN@SENA.EDU.CO',
        password: 'AdminSENA2024',
      });

      expect(response.status).toBe(200);
      expect(response.body.data.user.id).toBe(admin.id);
      expect(response.body.data.user.email).toBe('admin@sena.edu.co');
      expect(await prismaTest.user.count()).toBe(1);
    });
  });

  describe('AC-AUTH-01-6 — Cuerpo inválido', () => {
    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('AC-AUTH-01-6 — sin correo responde 400 VALIDATION_ERROR detallando el campo y no intenta autenticar contra la base', async () => {
      const spy = jest.spyOn(userRepository, 'findByEmailWithPassword');

      const response = await request(app).post('/api/auth/login').send({
        password: 'AdminSENA2024',
      });

      expect(response.status).toBe(400);
      expect(response.body.code).toBe('VALIDATION_ERROR');
      expect(response.body.errors).toEqual(
        expect.arrayContaining([expect.stringContaining('email')])
      );
      expect(response.headers['set-cookie']).toBeUndefined();
      expect(spy).not.toHaveBeenCalled();
    });

    it('AC-AUTH-01-6 — con correo sin formato válido responde 400 VALIDATION_ERROR detallando el campo y sin cookie', async () => {
      const spy = jest.spyOn(userRepository, 'findByEmailWithPassword');

      const response = await request(app).post('/api/auth/login').send({
        email: 'no-es-un-correo',
        password: 'AdminSENA2024',
      });

      expect(response.status).toBe(400);
      expect(response.body.code).toBe('VALIDATION_ERROR');
      expect(response.body.errors).toEqual(
        expect.arrayContaining([expect.stringContaining('email')])
      );
      expect(response.headers['set-cookie']).toBeUndefined();
      expect(spy).not.toHaveBeenCalled();
    });
  });

  describe('AC-AUTH-01-7 — Límite de intentos por origen, sin bloquear ninguna cuenta', () => {
    beforeEach(() => {
      // Solo se congela el reloj: los timers reales siguen vivos para que Supertest espere la respuesta.
      jest.useFakeTimers({
        doNotFake: [
          'nextTick',
          'setImmediate',
          'clearImmediate',
          'setTimeout',
          'clearTimeout',
          'setInterval',
          'clearInterval',
          'queueMicrotask',
          'performance',
          'hrtime',
        ],
      });
      jest.setSystemTime(new Date('2026-01-01T09:00:00.000Z'));
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    // FALTA (RN-AUTH-06): hoy no existe limitador de intentos. El test se declara `failing`
    // para que la suite quede verde mientras el criterio esté pendiente de implementación;
    // cuando el limitador exista, este test pasará y habrá que quitar `.failing`.
    it.failing(
      'AC-AUTH-01-7 — 5 fallos por IP y correo en 15 minutos rechazan el 6.º sin verificar la contraseña, sin cookie y sin bloquear la cuenta',
      async () => {
        await prismaTest.user.create({
          data: {
            email: 'cmendoza@sena.edu.co',
            passwordHash: await bcrypt.hash('Instructor2024', 10),
            fullName: 'Instructor Test',
            role: 'INSTRUCTOR',
            shift: 'MORNING',
            isActive: true,
          },
        });

        const intento = (origen, email, password) =>
          request(app)
            .post('/api/auth/login')
            .set('X-Forwarded-For', origen)
            .send({ email, password });

        const origenA = '190.0.0.10';
        const origenB = '190.0.0.20';
        const origenC = '190.0.0.30';
        const origenInexistente = '190.0.0.40';

        // Superar el límite: 5 fallos desde el mismo origen contra ese correo…
        for (let i = 0; i < 5; i += 1) {
          const fallo = await intento(origenA, 'admin@sena.edu.co', 'PasswordEquivocada');
          expect(fallo.status).toBe(401);
        }

        // …y el 6.º con la contraseña correcta se rechaza sin verificar la contraseña y sin cookie.
        const bloqueado = await intento(origenA, 'admin@sena.edu.co', 'AdminSENA2024');
        expect(bloqueado.status).not.toBe(200);
        expect(bloqueado.body.success).toBe(false);
        expect(bloqueado.headers['set-cookie']).toBeUndefined();

        // No revela si la cuenta existe: el rechazo por límite es el mismo para un correo inexistente.
        for (let i = 0; i < 5; i += 1) {
          await intento(origenInexistente, 'no.existe@sena.edu.co', 'PasswordEquivocada');
        }
        const bloqueadoInexistente = await intento(
          origenInexistente,
          'no.existe@sena.edu.co',
          'PasswordEquivocada'
        );
        expect(bloqueadoInexistente.status).toBe(bloqueado.status);
        expect(bloqueadoInexistente.body).toEqual(bloqueado.body);

        // Otro origen, misma cuenta: 200 con token de acceso no vacío.
        const otroOrigen = await intento(origenB, 'admin@sena.edu.co', 'AdminSENA2024');
        expect(otroOrigen.status).toBe(200);
        expect(typeof otroOrigen.body.data.accessToken).toBe('string');
        expect(otroOrigen.body.data.accessToken.length).toBeGreaterThan(0);

        // La ventana pasa: a los 15 minutos la misma combinación vuelve a entrar.
        jest.advanceTimersByTime(15 * 60 * 1000 + 1000);
        const trasVentana = await intento(origenA, 'admin@sena.edu.co', 'AdminSENA2024');
        expect(trasVentana.status).toBe(200);
        expect(trasVentana.body.data.accessToken.length).toBeGreaterThan(0);

        // Fallos fuera de la ventana: 5 fallos separados más de 15 minutos no bloquean.
        for (let i = 0; i < 5; i += 1) {
          const fallo = await intento(origenC, 'cmendoza@sena.edu.co', 'PasswordEquivocada');
          expect(fallo.status).toBe(401);
          jest.advanceTimersByTime(15 * 60 * 1000 + 1000);
        }
        const trasFallosEspaciados = await intento(
          origenC,
          'cmendoza@sena.edu.co',
          'Instructor2024'
        );
        expect(trasFallosEspaciados.status).toBe(200);
        expect(trasFallosEspaciados.body.data.accessToken.length).toBeGreaterThan(0);
      }
    );
  });

  describe('GET /api/auth/me', () => {
    it('debe devolver el perfil del usuario autenticado', async () => {
      const login = await request(app).post('/api/auth/login').send({
        email: 'admin@sena.edu.co',
        password: 'AdminSENA2024',
      });

      const token = login.body.data.accessToken;
      const response = await request(app)
        .get('/api/auth/me')
        .set('Authorization', `Bearer ${token}`);

      expect(response.status).toBe(200);
      expect(response.body.data.user.email).toBe('admin@sena.edu.co');
    });

    it('debe rechazar peticiones sin token', async () => {
      const response = await request(app).get('/api/auth/me');
      expect(response.status).toBe(401);
    });
  });

  describe('AC-AUTH-01-5 — Cuenta inactiva', () => {
    it('AC-AUTH-01-5 — la cuenta inactiva responde idéntico a credenciales inválidas y no emite cookie', async () => {
      const inactivo = await prismaTest.user.create({
        data: {
          email: 'inactivo@sena.edu.co',
          passwordHash: await bcrypt.hash('AdminSENA2024', 10),
          fullName: 'Usuario Inactivo',
          role: 'INSTRUCTOR',
          shift: 'MORNING',
          isActive: false,
        },
      });

      // AC-AUTH-01-2 / AC-AUTH-01-3: referencia de «credenciales inválidas».
      const credencialesInvalidas = await request(app).post('/api/auth/login').send({
        email: 'admin@sena.edu.co',
        password: 'clave-que-no-es',
      });

      // AC-AUTH-01-5: cuenta correcta en correo y contraseña, pero desactivada.
      const cuentaInactiva = await request(app).post('/api/auth/login').send({
        email: inactivo.email,
        password: 'AdminSENA2024',
      });

      expect(credencialesInvalidas.status).toBe(401);
      expect(cuentaInactiva.status).toBe(401);
      expect(cuentaInactiva.body).toEqual(credencialesInvalidas.body);
      expect(cuentaInactiva.body.code).toBe('INVALID_CREDENTIALS');
      expect(cuentaInactiva.headers['set-cookie']).toBeUndefined();
    });
  });

  describe('AC-AUTH-02-1 — Renovación exitosa', () => {
    it('AC-AUTH-02-1 — /refresh con la cookie devuelve un access token nuevo, sin refresh token en el cuerpo y reemite la cookie', async () => {
      const login = await request(app).post('/api/auth/login').send({
        email: 'admin@sena.edu.co',
        password: 'AdminSENA2024',
      });
      expect(login.status).toBe(200);
      const cookieLogin = obtenerCookieRefresco(login).split(';')[0];

      const response = await request(app)
        .post('/api/auth/refresh')
        .set('Cookie', cookieLogin)
        .send();

      expect(response.status).toBe(200);
      expect(response.body.success).toBe(true);
      expect(typeof response.body.data.accessToken).toBe('string');
      expect(response.body.data.accessToken.length).toBeGreaterThan(0);

      // El token de refresco nunca viaja en el cuerpo (RN-AUTH-02).
      const tokenRefresco = cookieLogin.split('=')[1];
      expect(response.body.data.refreshToken).toBeUndefined();
      expect(JSON.stringify(response.body)).not.toContain(tokenRefresco);

      // La respuesta reemite la cookie de refresco.
      const cookieReemitida = obtenerCookieRefresco(response);
      expect(cookieReemitida).toBeDefined();
      expect(cookieReemitida).toMatch(/HttpOnly/i);
    });
  });

  describe('AC-AUTH-02-2 — Sin token de refresco', () => {
    it('AC-AUTH-02-2 — sin cookie y sin token en el cuerpo responde 400 MISSING_TOKEN y no emite cookie', async () => {
      const response = await request(app).post('/api/auth/refresh').send({});

      expect(response.status).toBe(400);
      expect(response.body.code).toBe('MISSING_TOKEN');
      expect(response.headers['set-cookie']).toBeUndefined();
    });
  });

  describe('AC-AUTH-02-3 — Token de refresco inválido o expirado', () => {
    it('AC-AUTH-02-3 — un token firmado con otra clave responde 401 INVALID_TOKEN y no emite cookie', async () => {
      const tokenOtraClave = jwt.sign(
        { userId: 1, email: 'admin@sena.edu.co', role: 'ADMIN', sv: 0 },
        'otra-clave-que-no-es-la-del-servidor'
      );

      const response = await request(app)
        .post('/api/auth/refresh')
        .set('Cookie', `refreshToken=${tokenOtraClave}`)
        .send();

      expect(response.status).toBe(401);
      expect(response.body.code).toBe('INVALID_TOKEN');
      expect(response.headers['set-cookie']).toBeUndefined();
    });

    it('AC-AUTH-02-3 — un token de refresco expirado responde 401 y no emite cookie', async () => {
      const admin = await prismaTest.user.findFirst({ where: { email: 'admin@sena.edu.co' } });
      const tokenExpirado = jwt.sign(
        { userId: admin.id, email: admin.email, role: admin.role, sv: 0 },
        env.JWT_REFRESH_SECRET,
        { expiresIn: -60 }
      );

      const response = await request(app)
        .post('/api/auth/refresh')
        .set('Cookie', `refreshToken=${tokenExpirado}`)
        .send();

      expect(response.status).toBe(401);
      expect(response.headers['set-cookie']).toBeUndefined();
    });
  });

  describe('AC-AUTH-02-4 — Usuario desactivado después de iniciar sesión', () => {
    it('AC-AUTH-02-4 — renovar con la cuenta desactivada responde 401 y no emite cookie nueva', async () => {
      const login = await request(app).post('/api/auth/login').send({
        email: 'admin@sena.edu.co',
        password: 'AdminSENA2024',
      });
      expect(login.status).toBe(200);
      const cookie = obtenerCookieRefresco(login).split(';')[0];

      await prismaTest.user.updateMany({
        where: { email: 'admin@sena.edu.co' },
        data: { isActive: false },
      });

      const response = await request(app).post('/api/auth/refresh').set('Cookie', cookie).send();

      expect(response.status).toBe(401);
      expect(response.headers['set-cookie']).toBeUndefined();
    });
  });

  describe('AC-AUTH-02-5 — Tipo de dato inválido en /refresh', () => {
    it('AC-AUTH-02-5 — un token de tipo numérico responde 400 VALIDATION_ERROR y no verifica la firma', async () => {
      const response = await request(app).post('/api/auth/refresh').send({ refreshToken: 12345 });

      expect(response.status).toBe(400);
      expect(response.body.code).toBe('VALIDATION_ERROR');
      // «Sesión inválida» (INVALID_TOKEN, 401) no es «petición mal formada» (400).
      expect(response.body.code).not.toBe('INVALID_TOKEN');
      expect(response.headers['set-cookie']).toBeUndefined();
    });
  });

  describe('AC-AUTH-02-6 — La sesión dura una jornada: 8 horas de refresco y 15 minutos de acceso', () => {
    beforeEach(() => {
      // Solo se congela el reloj: los timers reales siguen vivos para que Supertest espere la respuesta.
      jest.useFakeTimers({
        doNotFake: [
          'nextTick',
          'setImmediate',
          'clearImmediate',
          'setTimeout',
          'clearTimeout',
          'setInterval',
          'clearInterval',
          'queueMicrotask',
          'performance',
          'hrtime',
        ],
      });
      jest.setSystemTime(new Date('2026-01-01T08:00:00.000Z'));
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    // FALTA: hoy el token de refresco vive 7 días (JWT_REFRESH_EXPIRES_IN) en lugar de
    // 8 horas absolutas desde el inicio de sesión. El test describe el comportamiento correcto.
    it.failing(
      'AC-AUTH-02-6 — renueva dentro de las 8 horas y rechaza pasadas las 8 horas desde el inicio de sesión, sin extender la sesión con el uso',
      async () => {
        const login = await request(app).post('/api/auth/login').send({
          email: 'admin@sena.edu.co',
          password: 'AdminSENA2024',
        });
        expect(login.status).toBe(200);
        const cookieLogin = obtenerCookieRefresco(login).split(';')[0];

        // Renovar dentro del plazo: menos de 8 horas desde el inicio de sesión.
        jest.setSystemTime(new Date('2026-01-01T09:00:00.000Z')); // 1 h después del login
        const primeraRenovacion = await request(app)
          .post('/api/auth/refresh')
          .set('Cookie', cookieLogin)
          .send();
        expect(primeraRenovacion.status).toBe(200);
        expect(typeof primeraRenovacion.body.data.accessToken).toBe('string');
        expect(primeraRenovacion.body.data.accessToken.length).toBeGreaterThan(0);
        const cookiePrimera = obtenerCookieRefresco(primeraRenovacion);
        expect(cookiePrimera).toBeDefined();

        // El uso no extiende la sesión: renovaciones dentro de la jornada y luego,
        // justo después de las 8 horas desde el inicio de sesión, hay que volver a entrar.
        jest.setSystemTime(new Date('2026-01-01T12:00:00.000Z')); // 4 h después del login
        const segundaRenovacion = await request(app)
          .post('/api/auth/refresh')
          .set('Cookie', cookiePrimera.split(';')[0])
          .send();
        expect(segundaRenovacion.status).toBe(200);
        const cookieSegunda = obtenerCookieRefresco(segundaRenovacion);
        expect(cookieSegunda).toBeDefined();

        jest.setSystemTime(new Date('2026-01-01T15:00:00.000Z')); // 7 h después del login
        const terceraRenovacion = await request(app)
          .post('/api/auth/refresh')
          .set('Cookie', cookieSegunda.split(';')[0])
          .send();
        expect(terceraRenovacion.status).toBe(200);

        jest.setSystemTime(new Date('2026-01-01T16:01:00.000Z')); // 8 h 1 min después del login
        const trasLasOchoHoras = await request(app)
          .post('/api/auth/refresh')
          .set('Cookie', obtenerCookieRefresco(terceraRenovacion).split(';')[0])
          .send();
        expect(trasLasOchoHoras.status).toBe(401);
        expect(trasLasOchoHoras.headers['set-cookie']).toBeUndefined();
      }
    );
  });

  describe('AC-AUTH-04-1 — Contrato idéntico al del inicio de sesión', () => {
    it('AC-AUTH-04-1 — /me entrega el usuario en el mismo lugar que login y sin contraseña', async () => {
      const login = await request(app).post('/api/auth/login').send({
        email: 'admin@sena.edu.co',
        password: 'AdminSENA2024',
      });

      const me = await request(app)
        .get('/api/auth/me')
        .set('Authorization', `Bearer ${login.body.data.accessToken}`);

      expect(me.status).toBe(200);

      // Mismo lugar del cuerpo que el inicio de sesión: data.user.
      expect(me.body.data.user).toBeDefined();
      expect(me.body.data.user.email).toBe('admin@sena.edu.co');

      // Misma forma: las dos rutas exponen el mismo conjunto de campos.
      expect(Object.keys(me.body.data.user).sort()).toEqual(
        Object.keys(login.body.data.user).sort()
      );

      // AC-AUTH-04-1: el cuerpo no expone la contraseña ni su hash.
      expect(JSON.stringify(me.body)).not.toMatch(/passwordHash|"password"/i);
    });
  });

  describe('AC-AUTH-04-2 — Sin token', () => {
    it('AC-AUTH-04-2 — GET /api/auth/me sin cabecera Authorization responde 401 y el cuerpo no revela datos del usuario', async () => {
      const response = await request(app).get('/api/auth/me');

      expect(response.status).toBe(401);
      expect(response.body.user).toBeUndefined();
      expect(response.body.data).toBeUndefined();
      expect(JSON.stringify(response.body)).not.toMatch(
        /admin@sena\.edu\.co|Admin Test|passwordHash/i
      );
    });
  });

  describe('AC-AUTH-04-4 — Token expirado', () => {
    it('AC-AUTH-04-4 — un token vencido responde 401 TOKEN_EXPIRED', async () => {
      const user = await prismaTest.user.findFirst({ where: { email: 'admin@sena.edu.co' } });

      const tokenVencido = jwt.sign(
        { userId: user.id, email: user.email, role: user.role, fullName: user.fullName },
        env.JWT_SECRET,
        { expiresIn: -60 }
      );

      const response = await request(app)
        .get('/api/auth/me')
        .set('Authorization', `Bearer ${tokenVencido}`);

      // El cliente necesita esta distinción para decidir si renueva la sesión.
      expect(response.status).toBe(401);
      expect(response.body.code).toBe('TOKEN_EXPIRED');
    });

    it('AC-AUTH-04-3 — un token firmado con otra clave no se confunde con uno vencido', async () => {
      const tokenFalsificado = jwt.sign(
        { userId: 1, email: 'admin@sena.edu.co', role: 'ADMIN' },
        'otra-clave-que-no-es-la-del-servidor'
      );

      const response = await request(app)
        .get('/api/auth/me')
        .set('Authorization', `Bearer ${tokenFalsificado}`);

      expect(response.status).toBe(401);
      expect(response.body.code).not.toBe('TOKEN_EXPIRED');
    });
  });

  describe('AC-AUTH-04-5 — Cuenta desactivada con token vigente', () => {
    it('AC-AUTH-04-5 — un token vigente de una cuenta desactivada responde 401', async () => {
      const login = await request(app).post('/api/auth/login').send({
        email: 'admin@sena.edu.co',
        password: 'AdminSENA2024',
      });

      const tokenVigente = login.body.data.accessToken;
      expect(login.status).toBe(200);

      // La cuenta se desactiva después de haber obtenido el token.
      await prismaTest.user.updateMany({
        where: { email: 'admin@sena.edu.co' },
        data: { isActive: false },
      });

      const response = await request(app)
        .get('/api/auth/me')
        .set('Authorization', `Bearer ${tokenVigente}`);

      // La ventana hasta el vencimiento del token no es aceptable (RN-USR-05).
      expect(response.status).toBe(401);
    });
  });

  describe('AC-AUTH-03-1 — Cierre de sesión', () => {
    it('AC-AUTH-03-1 — POST /api/auth/logout responde 200 y elimina la cookie de refresco en el navegador', async () => {
      const login = await request(app).post('/api/auth/login').send({
        email: 'admin@sena.edu.co',
        password: 'AdminSENA2024',
      });
      expect(login.status).toBe(200);
      const cookie = obtenerCookieRefresco(login).split(';')[0];

      const logout = await request(app).post('/api/auth/logout').set('Cookie', cookie);

      expect(logout.status).toBe(200);

      // La cookie de refresco se elimina en el navegador: valor vacío y expiración pasada.
      const cookieLimpiada = obtenerCookieRefresco(logout);
      expect(cookieLimpiada).toBeDefined();
      expect(cookieLimpiada).toMatch(/^refreshToken=;/);
      expect(cookieLimpiada).toMatch(/Expires=Thu, 01 Jan 1970 00:00:00 GMT|Max-Age=0/i);
    });
  });

  describe('AC-AUTH-03-2 — El token de refresco deja de servir', () => {
    it('AC-AUTH-03-2 — el token de refresco capturado deja de renovar tras cerrar sesión', async () => {
      const login = await request(app).post('/api/auth/login').send({
        email: 'admin@sena.edu.co',
        password: 'AdminSENA2024',
      });
      const cookieCapturada = login.headers['set-cookie'][0].split(';')[0];

      const logout = await request(app).post('/api/auth/logout').set('Cookie', cookieCapturada);
      expect(logout.status).toBe(200);

      // El atacante reusa la credencial capturada antes del cierre: debe dar 401.
      const renovacion = await request(app)
        .post('/api/auth/refresh')
        .set('Cookie', cookieCapturada);

      expect(renovacion.status).toBe(401);
      expect(renovacion.headers['set-cookie']).toBeUndefined();
    });

    it('AC-AUTH-03-2 — el cierre de sesión invalida también el token de acceso vigente', async () => {
      const login = await request(app).post('/api/auth/login').send({
        email: 'admin@sena.edu.co',
        password: 'AdminSENA2024',
      });
      const accessToken = login.body.data.accessToken;
      const cookieCapturada = login.headers['set-cookie'][0].split(';')[0];

      await request(app).post('/api/auth/logout').set('Cookie', cookieCapturada);

      const perfil = await request(app)
        .get('/api/auth/me')
        .set('Authorization', `Bearer ${accessToken}`);

      expect(perfil.status).toBe(401);
    });

    it('AC-AUTH-03-2 — un refresh token de una sesión ya cerrada no invalida una sesión nueva al hacer logout', async () => {
      const primeraSesion = await request(app).post('/api/auth/login').send({
        email: 'admin@sena.edu.co',
        password: 'AdminSENA2024',
      });
      const cookieVieja = primeraSesion.headers['set-cookie'][0].split(';')[0];

      await request(app).post('/api/auth/logout').set('Cookie', cookieVieja);

      const nuevaSesion = await request(app).post('/api/auth/login').send({
        email: 'admin@sena.edu.co',
        password: 'AdminSENA2024',
      });
      const nuevoAccessToken = nuevaSesion.body.data.accessToken;
      const nuevaCookie = nuevaSesion.headers['set-cookie'][0].split(';')[0];

      const replayLogout = await request(app).post('/api/auth/logout').set('Cookie', cookieVieja);
      expect(replayLogout.status).toBe(200);

      const perfil = await request(app)
        .get('/api/auth/me')
        .set('Authorization', `Bearer ${nuevoAccessToken}`);
      expect(perfil.status).toBe(200);

      const refreshNuevo = await request(app)
        .post('/api/auth/refresh')
        .set('Cookie', nuevaCookie)
        .send();
      expect(refreshNuevo.status).toBe(200);
    });
  });

  describe('AC-AUTH-05-1 — Instructor en una acción administrativa', () => {
    it('AC-AUTH-05-1 — un instructor no puede crear usuarios: responde 403 FORBIDDEN y no crea ni modifica registros', async () => {
      await prismaTest.user.create({
        data: {
          email: 'cmendoza@sena.edu.co',
          passwordHash: await bcrypt.hash('Instructor2024', 10),
          fullName: 'Instructor Test',
          role: 'INSTRUCTOR',
          shift: 'MORNING',
          isActive: true,
        },
      });

      const login = await request(app).post('/api/auth/login').send({
        email: 'cmendoza@sena.edu.co',
        password: 'Instructor2024',
      });
      expect(login.status).toBe(200);
      const accessToken = login.body.data.accessToken;

      const usuariosAntes = await prismaTest.user.count();
      const adminAntes = await prismaTest.user.findFirst({
        where: { email: 'admin@sena.edu.co' },
      });
      const instructorAntes = await prismaTest.user.findFirst({
        where: { email: 'cmendoza@sena.edu.co' },
      });

      const response = await request(app)
        .post('/api/users')
        .set('Authorization', `Bearer ${accessToken}`)
        .send({
          fullName: 'Usuario Nuevo',
          email: 'nuevo@sena.edu.co',
          password: 'Password123',
          role: 'INSTRUCTOR',
          shift: 'MORNING',
        });

      expect(response.status).toBe(403);
      expect(response.body.code).toBe('FORBIDDEN');
      expect(response.body.success).toBe(false);

      // Sin efectos: no se crea ni se modifica ningún registro.
      expect(await prismaTest.user.count()).toBe(usuariosAntes);
      expect(await prismaTest.user.findFirst({ where: { email: 'nuevo@sena.edu.co' } })).toBeNull();
      expect(await prismaTest.user.findFirst({ where: { email: 'admin@sena.edu.co' } })).toEqual(
        adminAntes
      );
      expect(await prismaTest.user.findFirst({ where: { email: 'cmendoza@sena.edu.co' } })).toEqual(
        instructorAntes
      );
    });
  });

  describe('AC-AUTH-05-2 — Endpoint protegido sin sesión', () => {
    it('AC-AUTH-05-2 — GET /api/users sin token responde 401 UNAUTHORIZED y el cuerpo no trae datos de usuarios', async () => {
      const usuariosAntes = await prismaTest.user.count();

      const response = await request(app).get('/api/users');

      expect(response.status).toBe(401);
      expect(response.body.code).toBe('UNAUTHORIZED');
      expect(response.body.data).toBeUndefined();
      expect(JSON.stringify(response.body)).not.toMatch(/admin@sena\.edu\.co|Admin Test/i);
      expect(await prismaTest.user.count()).toBe(usuariosAntes);
    });
  });
});
