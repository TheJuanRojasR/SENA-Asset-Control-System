const MAX_ATTEMPTS = 5;
const WINDOW_MS = 15 * 60 * 1000;
const PRUNE_THRESHOLD = 1000;

/**
 * Mapa en memoria: clave `${ip}|${email}` -> arreglo de marcas de tiempo (ms epoch).
 * Usa exclusivamente `Date.now()` (sin timers) para que la ventana deslizante sea
 * determinista y compatible con relojes simulados en pruebas.
 */
const attempts = new Map();

const buildKey = (ip, email) => {
  const normalizedIp = String(ip || 'unknown').trim();
  const normalizedEmail = String(email || '')
    .trim()
    .toLowerCase();
  return `${normalizedIp}|${normalizedEmail}`;
};

const pruneKey = (key, now) => {
  const timestamps = attempts.get(key);
  if (!timestamps) return [];

  const active = timestamps.filter((ts) => now - ts < WINDOW_MS);
  if (active.length === 0) {
    attempts.delete(key);
  } else if (active.length !== timestamps.length) {
    attempts.set(key, active);
  }
  return active;
};

const pruneExpiredKeys = (now) => {
  for (const key of attempts.keys()) {
    pruneKey(key, now);
  }
};

export const LOGIN_LIMITER_CONFIG = {
  MAX_ATTEMPTS,
  WINDOW_MS,
};

/**
 * RN-AUTH-06: limita los intentos fallidos de inicio de sesión por combinación
 * de IP de origen y correo (5 fallos en una ventana deslizante de 15 minutos),
 * sin bloquear la cuenta.
 */
export const loginLimiter = {
  buildKey,

  isBlocked(ip, email) {
    const key = buildKey(ip, email);
    const active = pruneKey(key, Date.now());
    return active.length >= MAX_ATTEMPTS;
  },

  registerFailure(ip, email) {
    const now = Date.now();
    if (attempts.size >= PRUNE_THRESHOLD) {
      pruneExpiredKeys(now);
    }

    const key = buildKey(ip, email);
    const active = pruneKey(key, now);
    active.push(now);
    attempts.set(key, active);
    return active.length;
  },

  reset(ip, email) {
    attempts.delete(buildKey(ip, email));
  },

  __resetAll() {
    attempts.clear();
  },
};
