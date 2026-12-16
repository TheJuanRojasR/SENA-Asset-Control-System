import { z } from 'zod';

/**
 * RN-PRE-04 / RN-PRE-10: la devolución es de unidades concretas (por serial) y cada una
 * lleva su condición de retorno obligatoria, con dos ejes cerrados y una descripción libre.
 * `requestId` es opcional pero, si viene, permite validar que la unidad pertenece a esa
 * solicitud (invariante de AC-PRE-02-5).
 *
 * Nota sobre RN-PRE-10: Prisma no admite `Ñ` en identificadores de enum (`SIN_DANO`, `DANADO`).
 * La API acepta los literales exactos de la especificación (`SIN_DAÑO`, `DAÑADO`) además de
 * sus equivalentes ASCII y los normaliza al enum de Prisma.
 */
const damageStateInput = z
  .enum(['SIN_DAÑO', 'SIN_DANO', 'DESGASTE_NORMAL', 'DAÑADO', 'DANADO'], {
    errorMap: () => ({
      message: 'La condición de retorno (estado al devolver) es obligatoria',
    }),
  })
  .transform((value) => ({ SIN_DAÑO: 'SIN_DANO', DAÑADO: 'DANADO' })[value] || value);

const newReturnUnitsSchema = z.object({
  requestId: z.number().int().positive().optional(),
  returns: z
    .array(
      z.object({
        serialNumber: z.string().min(1, 'El número de serie es obligatorio'),
        functioning: z.enum(['FUNCIONA', 'FUNCIONA_CON_FALLA', 'NO_FUNCIONA'], {
          errorMap: () => ({
            message: 'La condición de retorno (funcionamiento) es obligatoria',
          }),
        }),
        damageState: damageStateInput,
        description: z.string().optional(),
      })
    )
    .min(1, 'Debe indicar al menos una unidad'),
});

// Compatibilidad temporal mientras #108 migra loan.service/loan.controller al contrato por serial.
const legacyReturnUnitsSchema = z.object({
  unitIds: z.array(z.number().int().positive()).min(1),
  physicalStateReturned: z.enum(['GOOD', 'REGULAR', 'DAMAGED', 'DISPOSED']).optional(),
});

export const returnUnitsSchema = z.union([newReturnUnitsSchema, legacyReturnUnitsSchema]);

export const listReturnsQuerySchema = z.object({
  serialNumber: z.string().optional(),
  itemId: z.coerce.number().int().positive().optional(),
  from: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional(),
  to: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional(),
  page: z.coerce.number().int().positive().default(1),
  limit: z.coerce.number().int().positive().max(100).default(20),
});
