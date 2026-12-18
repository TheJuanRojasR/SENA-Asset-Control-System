import { prisma } from '../config/database.js';
import { requestRepository } from '../repositories/request.repository.js';
import { itemRepository } from '../repositories/item.repository.js';
import { environmentRepository } from '../repositories/environment.repository.js';
import { AppError } from '../utils/AppError.js';
import { HTTP_STATUS } from '../constants/httpStatus.js';

export const requestService = {
  async createRequest(requesterId, data) {
    const { environmentId, shift, estimatedDate, observations, items } = data;

    if (!items || items.length === 0) {
      throw new AppError('Debe incluir al menos un ítem', HTTP_STATUS.BAD_REQUEST, 'EMPTY_ITEMS');
    }

    if (environmentId) {
      const environment = await environmentRepository.findById(environmentId);
      if (!environment) {
        throw new AppError(
          'Ambiente no encontrado',
          HTTP_STATUS.NOT_FOUND,
          'ENVIRONMENT_NOT_FOUND'
        );
      }
    }

    const itemIds = items.map((i) => i.itemId);
    const uniqueItemIds = new Set(itemIds);
    if (uniqueItemIds.size !== itemIds.length) {
      throw new AppError(
        'No puede repetir ítems en la solicitud',
        HTTP_STATUS.BAD_REQUEST,
        'DUPLICATED_ITEMS'
      );
    }

    return prisma.$transaction(async (tx) => {
      const itemById = new Map();
      // Validación y reserva atómicas: evita overbooking entre solicitudes simultáneas.
      for (const { itemId, requestedQty } of items) {
        const item = await itemRepository.findById(itemId);
        itemById.set(itemId, item);
        if (!item) {
          throw new AppError(
            `Ítem no encontrado: ${itemId}`,
            HTTP_STATUS.NOT_FOUND,
            'ITEM_NOT_FOUND'
          );
        }

        // AC-ITE-06-1 / RN-INV-45: un elemento dado de baja deja de ofrecerse para
        // solicitudes nuevas, aunque conserve unidades físicas en inventario.
        if (!item.isActive) {
          throw new AppError(
            `Ítem no disponible: ${item.name}`,
            HTTP_STATUS.CONFLICT,
            'ITEM_NOT_AVAILABLE'
          );
        }

        // RN-INV-11: el consumible se controla por cantidad, no por unidades físicas.
        const available = item.isConsumable
          ? item.stock ?? 0
          : await requestRepository.countAvailableUnitsByItemId(itemId, { tx });
        if (available < requestedQty) {
          throw new AppError(
            `Stock insuficiente para ${item.name}. Disponible: ${available}, solicitado: ${requestedQty}`,
            HTTP_STATUS.CONFLICT,
            'INSUFFICIENT_STOCK'
          );
        }
      }

      const code = await generateRequestCode({ tx });

      const request = await requestRepository.create(
        {
          code,
          requesterId,
          environmentId,
          shift,
          estimatedDate: estimatedDate ? new Date(estimatedDate) : undefined,
          observations,
          status: 'PENDING',
          requestItems: {
            create: items.map(({ itemId, requestedQty }) => ({
              itemId,
              requestedQty,
            })),
          },
        },
        { tx }
      );

      // Reserva inmediata: las unidades quedan apartadas desde la creación. Un consumible
      // no se reserva por fecha (RN-INV-11): solo se reservan unidades serializadas.
      for (const requestItem of request.requestItems) {
        const item = itemById.get(requestItem.itemId);
        if (item?.isConsumable) continue;
        await assignUnitsToRequestItem(
          requestItem.id,
          requestItem.itemId,
          requestItem.requestedQty,
          tx,
          { actorId: requesterId, requestId: request.id }
        );
      }

      return { request: await requestRepository.findById(request.id, { tx }) };
    });
  },

  async listRequests(user, filters, pagination) {
    const isAdmin = user.role === 'ADMIN';
    const requesterId = isAdmin ? undefined : user.userId;

    const [requests, total] = await Promise.all([
      requestRepository.findMany({ filters, requesterId }, pagination),
      requestRepository.count({ filters, requesterId }),
    ]);

    return {
      data: requests,
      meta: {
        page: pagination.page,
        limit: pagination.limit,
        total,
        totalPages: Math.ceil(total / pagination.limit),
      },
    };
  },

  async getRequestById(user, id) {
    const request = await requestRepository.findById(id);
    if (!request) {
      throw new AppError('Solicitud no encontrada', HTTP_STATUS.NOT_FOUND, 'REQUEST_NOT_FOUND');
    }

    if (user.role !== 'ADMIN' && request.requesterId !== user.userId) {
      throw new AppError(
        'No tiene permisos para ver esta solicitud',
        HTTP_STATUS.FORBIDDEN,
        'FORBIDDEN'
      );
    }

    return { request };
  },

  async approveRequest(adminId, id) {
    return prisma.$transaction(async (tx) => {
      const request = await requestRepository.findById(id, { tx });
      if (!request) {
        throw new AppError('Solicitud no encontrada', HTTP_STATUS.NOT_FOUND, 'REQUEST_NOT_FOUND');
      }

      if (request.status !== 'PENDING') {
        throw new AppError(
          'Solo se pueden aprobar solicitudes pendientes',
          HTTP_STATUS.CONFLICT,
          'INVALID_STATUS'
        );
      }

      await requestRepository.update(
        id,
        {
          status: 'APPROVED',
          approvedById: adminId,
          approvedAt: new Date(),
        },
        { tx }
      );

      await Promise.all(
        request.requestItems.map((requestItem) =>
          requestRepository.updateRequestItem(
            requestItem.id,
            {
              approvedQty: requestItem.requestedQty,
            },
            { tx }
          )
        )
      );

      return { request: await requestRepository.findById(id, { tx }) };
    });
  },

  async rejectRequest(adminId, id, rejectionReason) {
    return prisma.$transaction(async (tx) => {
      const request = await requestRepository.findById(id, { tx });
      if (!request) {
        throw new AppError('Solicitud no encontrada', HTTP_STATUS.NOT_FOUND, 'REQUEST_NOT_FOUND');
      }

      if (request.status !== 'PENDING') {
        throw new AppError(
          'Solo se pueden rechazar solicitudes pendientes',
          HTTP_STATUS.CONFLICT,
          'INVALID_STATUS'
        );
      }

      // Liberar las unidades reservadas al crear la solicitud.
      await releaseAssignedUnits(id, tx);

      const updated = await requestRepository.update(
        id,
        {
          status: 'REJECTED',
          rejectionReason,
          rejectedById: adminId,
          rejectedAt: new Date(),
        },
        { tx }
      );

      return { request: updated };
    });
  },

  async packRequest(adminId, id) {
    return prisma.$transaction(async (tx) => {
      const request = await requestRepository.findById(id, { tx });
      if (!request) {
        throw new AppError('Solicitud no encontrada', HTTP_STATUS.NOT_FOUND, 'REQUEST_NOT_FOUND');
      }

      if (request.status !== 'APPROVED') {
        throw new AppError(
          'Solo se pueden empacar solicitudes aprobadas',
          HTTP_STATUS.CONFLICT,
          'INVALID_STATUS'
        );
      }

      const requestItems = await requestRepository.findRequestItemsByRequestId(id, { tx });

      // Las unidades se reservaron al crear la solicitud. Si falta alguna
      // (solicitudes anteriores a la reserva inmediata), se asigna aquí como respaldo.
      for (const requestItem of requestItems) {
        const item = await itemRepository.findById(requestItem.itemId);
        // RN-INV-11: el consumible no tiene unidades que asignar y su stock no cambia al
        // empacar, pero la cantidad se verifica también aquí (puede haber cambiado desde
        // que se creó la solicitud) y vuelve a verificarse al entregar.
        if (item?.isConsumable) {
          const neededQty = requestItem.approvedQty ?? requestItem.requestedQty;
          if ((item.stock ?? 0) < neededQty) {
            throw new AppError(
              `Stock insuficiente de ${item.name}`,
              HTTP_STATUS.CONFLICT,
              'INSUFFICIENT_STOCK'
            );
          }
          continue;
        }

        const needed = requestItem.approvedQty ?? requestItem.requestedQty;
        const assigned = countAssignedParentUnits(requestItem);
        const missing = needed - assigned;

        if (missing > 0) {
          await assignUnitsToRequestItem(requestItem.id, requestItem.itemId, missing, tx, {
            actorId: adminId,
            requestId: id,
          });
        }
      }

      await requestRepository.update(
        id,
        {
          status: 'PACKED',
          packedById: adminId,
          packedAt: new Date(),
        },
        { tx }
      );

      return { request: await requestRepository.findById(id, { tx }) };
    });
  },

  async deliverRequest(adminId, id) {
    return prisma.$transaction(async (tx) => {
      const request = await requestRepository.findById(id, { tx });
      if (!request) {
        throw new AppError('Solicitud no encontrada', HTTP_STATUS.NOT_FOUND, 'REQUEST_NOT_FOUND');
      }

      if (request.status !== 'PACKED') {
        throw new AppError(
          'Solo se pueden entregar solicitudes empacadas',
          HTTP_STATUS.CONFLICT,
          'INVALID_STATUS'
        );
      }

      const requestItems = await requestRepository.findRequestItemsByRequestId(id, { tx });

      await Promise.all(
        requestItems.map(async (requestItem) => {
          const deliveredQty = requestItem.approvedQty ?? requestItem.requestedQty;
          const item = await itemRepository.findById(requestItem.itemId);

          if (item?.isConsumable) {
            // RN-INV-11: el consumible se descuenta del stock al entregar, sin unidad.
            if ((item.stock ?? 0) < deliveredQty) {
              throw new AppError(
                `Stock insuficiente de ${item.name}`,
                HTTP_STATUS.CONFLICT,
                'INSUFFICIENT_STOCK'
              );
            }
            await tx.item.update({
              where: { id: item.id },
              data: { stock: { decrement: deliveredQty } },
            });
            await requestRepository.createMovement(
              {
                type: 'LOAN',
                itemId: item.id,
                quantity: deliveredQty,
                responsibleId: adminId,
                requestId: id,
                notes: 'Entrega de consumible',
              },
              { tx }
            );
            await requestRepository.updateRequestItem(requestItem.id, { deliveredQty }, { tx });
            return;
          }

          await requestRepository.updateRequestItem(requestItem.id, { deliveredQty }, { tx });

          await Promise.all(
            requestItem.assignedUnits.map(async (assignment) => {
              const unit = assignment.inventoryUnit;
              // RN-CTX-08 / AC-INV-11-5: al prestarse, la unidad queda ubicada en el
              // ambiente de destino de la solicitud.
              await requestRepository.updateInventoryUnit(
                unit.id,
                {
                  status: 'LOANED',
                  ...(request.environmentId ? { environmentId: request.environmentId } : {}),
                },
                { tx }
              );
              await tx.requestItemUnit.update({
                where: { id: assignment.id },
                data: { loanedAt: new Date() },
              });
              await requestRepository.createMovement(
                {
                  type: 'LOAN',
                  itemId: requestItem.itemId,
                  inventoryUnitId: unit.id,
                  quantity: 1,
                  responsibleId: adminId,
                  requestId: id,
                },
                { tx }
              );
            })
          );
        })
      );

      await requestRepository.update(
        id,
        {
          status: 'DELIVERED',
          deliveredById: adminId,
          deliveredAt: new Date(),
        },
        { tx }
      );

      return { request: await requestRepository.findById(id, { tx }) };
    });
  },

  async completeRequest(adminId, id) {
    return prisma.$transaction(async (tx) => {
      const request = await requestRepository.findById(id, { tx });
      if (!request) {
        throw new AppError('Solicitud no encontrada', HTTP_STATUS.NOT_FOUND, 'REQUEST_NOT_FOUND');
      }

      if (!['DELIVERED', 'PARTIALLY_RETURNED'].includes(request.status)) {
        throw new AppError(
          'Solo se pueden completar solicitudes entregadas o parcialmente devueltas',
          HTTP_STATUS.CONFLICT,
          'INVALID_STATUS'
        );
      }

      const requestItems = await requestRepository.findRequestItemsByRequestId(id, { tx });

      await Promise.all(
        requestItems.map(async (requestItem) => {
          const physicalState = requestItem.physicalStateApproved || 'OPERATIVO';

          await Promise.all(
            requestItem.assignedUnits.map(async (assignment) => {
              const unit = assignment.inventoryUnit;
              await requestRepository.updateInventoryUnit(
                unit.id,
                {
                  status: 'AVAILABLE',
                  physicalState,
                },
                { tx }
              );
              await tx.requestItemUnit.update({
                where: { id: assignment.id },
                data: {
                  returnedAt: new Date(),
                  physicalStateReturned: physicalState,
                  returnedById: adminId,
                },
              });
              await requestRepository.createMovement(
                {
                  type: 'RETURN',
                  itemId: requestItem.itemId,
                  inventoryUnitId: unit.id,
                  quantity: 1,
                  responsibleId: adminId,
                  requestId: id,
                },
                { tx }
              );
            })
          );

          const returnedQty = requestItem.deliveredQty;
          await requestRepository.updateRequestItem(requestItem.id, { returnedQty }, { tx });
        })
      );

      await requestRepository.update(
        id,
        {
          status: 'COMPLETED',
          completedAt: new Date(),
        },
        { tx }
      );

      return { request: await requestRepository.findById(id, { tx }) };
    });
  },

  async cancelRequest(userId, id) {
    return prisma.$transaction(async (tx) => {
      const request = await requestRepository.findById(id, { tx });
      if (!request) {
        throw new AppError('Solicitud no encontrada', HTTP_STATUS.NOT_FOUND, 'REQUEST_NOT_FOUND');
      }

      const user = await tx.user.findUnique({ where: { id: userId } });
      if (!user) {
        throw new AppError('Usuario no encontrado', HTTP_STATUS.NOT_FOUND, 'USER_NOT_FOUND');
      }

      const isAdmin = user.role === 'ADMIN';

      if (!isAdmin && request.requesterId !== userId) {
        throw new AppError(
          'No tiene permisos para cancelar esta solicitud',
          HTTP_STATUS.FORBIDDEN,
          'FORBIDDEN'
        );
      }

      // RN-SOL-05 / AC-SOL-07-1: el instructor cancela solo mientras la solicitud está
      // PENDING. Fuera de PENDING el rechazo es 403 y no toca las asignaciones.
      if (!isAdmin && request.status !== 'PENDING') {
        throw new AppError(
          'El instructor solo puede cancelar una solicitud pendiente',
          HTTP_STATUS.FORBIDDEN,
          'FORBIDDEN'
        );
      }

      // RN-SOL-06 / RN-SOL-08 / AC-SOL-07-2: el administrador cancela mientras la entrega
      // no se haya registrado (PENDING, APPROVED o PACKED). Una entrega ya registrada no
      // se cancela.
      if (isAdmin && !['PENDING', 'APPROVED', 'PACKED'].includes(request.status)) {
        throw new AppError(
          `No se puede cancelar una solicitud con estado '${request.status}'`,
          HTTP_STATUS.CONFLICT,
          'INVALID_STATUS'
        );
      }

      // Liberar unidades reservadas en cualquier estado cancelable.
      await releaseAssignedUnits(id, tx);

      const updated = await requestRepository.update(
        id,
        {
          status: 'CANCELLED',
        },
        { tx }
      );

      return { request: updated };
    });
  },
};

/**
 * Reserva unidades de inventario para un ítem de solicitud.
 * Ítems compuestos: reserva unidades padre junto con sus hijos disponibles
 * (aunque el ensamblaje esté incompleto; la UI muestra el faltante).
 * Ítems simples: reserva unidades directas.
 */
async function assignUnitsToRequestItem(requestItemId, itemId, qty, tx, { actorId, requestId } = {}) {
  if (qty <= 0) return;

  const components = await itemRepository.findComponents(itemId);

  if (components.length > 0) {
    const parentUnits = await tx.inventoryUnit.findMany({
      where: { itemId, status: 'AVAILABLE' },
      take: qty,
      include: {
        childUnits: {
          where: { status: 'AVAILABLE' },
        },
      },
      orderBy: { id: 'asc' },
    });

    if (parentUnits.length < qty) {
      throw new AppError(
        `Stock insuficiente de unidades para el ítem ${itemId}`,
        HTTP_STATUS.CONFLICT,
        'INSUFFICIENT_STOCK'
      );
    }

    for (const parentUnit of parentUnits) {
      await requestRepository.updateInventoryUnit(parentUnit.id, { status: 'RESERVED' }, { tx });
      await requestRepository.createRequestItemUnit(
        { requestItemId, inventoryUnitId: parentUnit.id },
        { tx }
      );

      await createReservationMovement({ itemId, unit: parentUnit, actorId, requestId }, tx);

      for (const childUnit of parentUnit.childUnits) {
        await requestRepository.updateInventoryUnit(childUnit.id, { status: 'RESERVED' }, { tx });
        await requestRepository.createRequestItemUnit(
          { requestItemId, inventoryUnitId: childUnit.id },
          { tx }
        );
        await createReservationMovement(
          { itemId: childUnit.itemId, unit: childUnit, actorId, requestId },
          tx
        );
      }
    }

    return;
  }

  const availableUnits = await requestRepository.findAvailableUnitsByItemId(itemId, qty, { tx });

  if (availableUnits.length < qty) {
    throw new AppError(
      `Stock insuficiente para el ítem ${itemId}`,
      HTTP_STATUS.CONFLICT,
      'INSUFFICIENT_STOCK'
    );
  }

  for (const unit of availableUnits) {
    await requestRepository.updateInventoryUnit(unit.id, { status: 'RESERVED' }, { tx });
    await requestRepository.createRequestItemUnit(
      { requestItemId, inventoryUnitId: unit.id },
      { tx }
    );
    await createReservationMovement({ itemId, unit, actorId, requestId }, tx);
  }
}

/**
 * RN-MOV-01: crear una solicitud deja un movimiento de reserva por unidad reservada, con
 * el actor que la creó y la solicitud asociada.
 */
async function createReservationMovement({ itemId, unit, actorId, requestId }, tx) {
  if (!requestId) return;
  await requestRepository.createMovement(
    {
      type: 'RESERVATION',
      itemId,
      inventoryUnitId: unit.id,
      quantity: 1,
      responsibleId: actorId ?? null,
      requestId,
    },
    { tx }
  );
}

/**
 * Libera todas las unidades asignadas a una solicitud (RESERVED → AVAILABLE)
 * conservando las filas de RequestItemUnit como traza consultable (AC-SOL-07-4).
 * Idempotente: sin asignaciones no hace nada.
 */
async function releaseAssignedUnits(requestId, tx) {
  const requestItems = await requestRepository.findRequestItemsByRequestId(requestId, { tx });
  const assignedUnits = requestItems.flatMap((item) => item.assignedUnits);

  if (assignedUnits.length === 0) return;

  const unitIds = assignedUnits.map((assignment) => assignment.inventoryUnitId);
  await tx.inventoryUnit.updateMany({
    where: { id: { in: unitIds } },
    data: { status: 'AVAILABLE' },
  });
}

/**
 * Cuenta las unidades padre asignadas a un ítem de solicitud.
 * En ítems compuestos los hijos también quedan asignados; solo las unidades
 * del propio ítem cuentan para la cantidad solicitada.
 */
function countAssignedParentUnits(requestItem) {
  return requestItem.assignedUnits.filter(
    (assignment) => assignment.inventoryUnit?.itemId === requestItem.itemId
  ).length;
}

async function generateRequestCode({ tx } = {}) {
  const now = new Date();
  const yyyymmdd = now.toISOString().slice(0, 10).replace(/-/g, '');
  const prefix = `SOL-${yyyymmdd}-`;
  const count = await requestRepository.countByCodePrefix(prefix, { tx });
  const next = count + 1;
  return `${prefix}${String(next).padStart(3, '0')}`;
}
