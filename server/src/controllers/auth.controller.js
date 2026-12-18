import { authService } from '../services/auth.service.js';
import { successResponse } from '../utils/response.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { HTTP_STATUS } from '../constants/httpStatus.js';

const buildRefreshCookieOptions = (maxAge) => ({
  httpOnly: true,
  secure: process.env.NODE_ENV === 'production',
  sameSite: 'strict',
  maxAge,
});

export const authController = {
  login: asyncHandler(async (req, res) => {
    const result = await authService.login(req.body, req.ip);
    res.cookie(
      'refreshToken',
      result.refreshToken,
      buildRefreshCookieOptions(result.refreshExpiresInMs)
    );

    successResponse(
      res,
      { user: result.user, accessToken: result.accessToken },
      'Inicio de sesión exitoso',
      HTTP_STATUS.OK
    );
  }),

  refresh: asyncHandler(async (req, res) => {
    const refreshToken = req.cookies?.refreshToken || req.body?.refreshToken;
    const result = await authService.refresh(refreshToken);

    res.cookie(
      'refreshToken',
      result.refreshToken,
      buildRefreshCookieOptions(result.refreshExpiresInMs)
    );
    successResponse(
      res,
      { user: result.user, accessToken: result.accessToken },
      'Token renovado',
      HTTP_STATUS.OK
    );
  }),

  logout: asyncHandler(async (req, res) => {
    // RN-AUTH-04: además de borrar la cookie, se invalida el par de tokens en el
    // servidor para que la credencial capturada deje de renovar (AC-AUTH-03-2).
    const refreshToken = req.cookies?.refreshToken || req.body?.refreshToken;
    await authService.logout(refreshToken);

    res.clearCookie('refreshToken', { httpOnly: true, sameSite: 'strict' });
    successResponse(res, null, 'Sesión cerrada', HTTP_STATUS.OK);
  }),

  me: asyncHandler(async (req, res) => {
    const result = await authService.me(req.user.userId);
    // AC-AUTH-04-1: el perfil se anida en `data.user` igual que en el inicio de sesión,
    // para que el cliente tenga una sola ruta de lectura del usuario.
    successResponse(res, result, 'Perfil obtenido');
  }),
};
