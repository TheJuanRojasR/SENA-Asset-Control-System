import { prisma } from '../config/database.js';

const defaultSelect = {
  id: true,
  itemId: true,
  serialNumber: true,
  environmentId: true,
  parentUnitId: true,
  status: true,
  physicalState: true,
  ownership: true,
  disposalInProgress: true,
  declaredLost: true,
  disposalReason: true,
  disposalStartedAt: true,
  disposalStartedById: true,
  disposalConfirmedAt: true,
  disposalConfirmedById: true,
  notes: true,
  createdAt: true,
  updatedAt: true,
  item: {
    select: {
      id: true,
      code: true,
      name: true,
      minStock: true,
    },
  },
  environment: {
    select: {
      id: true,
      code: true,
      name: true,
    },
  },
  parentUnit: {
    select: {
      id: true,
      serialNumber: true,
      item: {
        select: {
          id: true,
          code: true,
          name: true,
        },
      },
    },
  },
};

const ACTIVE_COMMITMENT_STATUSES = [
  'PENDING',
  'APPROVED',
  'PACKED',
  'DELIVERED',
  'PARTIALLY_DELIVERED',
];

export const inventoryRepository = {
  async findById(id) {
    return prisma.inventoryUnit.findFirst({
      where: { id },
      select: {
        ...defaultSelect,
        childUnits: {
          select: defaultSelect,
          orderBy: { serialNumber: 'asc' },
        },
      },
    });
  },

  /**
   * AC-USR-03-3: quién tiene una unidad ahora mismo. El préstamo real vive en
   * RequestItemUnit (loanedAt sin returnedAt); de ahí se sube a la solicitud y a su
   * solicitante para informar tenedor, estado y desde cuándo.
   */
  async findActiveLoan(unitId) {
    return prisma.requestItemUnit.findFirst({
      where: {
        inventoryUnitId: unitId,
        loanedAt: { not: null },
        returnedAt: null,
        lostAt: null,
        releasedAt: null,
      },
      orderBy: { loanedAt: 'desc' },
      select: {
        loanedAt: true,
        requestItem: {
          select: {
            request: {
              select: {
                id: true,
                code: true,
                status: true,
                requester: {
                  select: {
                    id: true,
                    fullName: true,
                    email: true,
                    isActive: true,
                  },
                },
              },
            },
          },
        },
      },
    });
  },

  async findBySerialNumber(serialNumber) {
    return prisma.inventoryUnit.findFirst({
      where: { serialNumber },
      select: defaultSelect,
    });
  },

  async create(data) {
    return prisma.inventoryUnit.create({
      data,
      select: defaultSelect,
    });
  },

  async update(id, data) {
    return prisma.inventoryUnit.update({
      where: { id },
      data,
      select: defaultSelect,
    });
  },

  async hardDelete(id) {
    return prisma.$transaction(async (tx) => {
      await tx.inventoryUnit.updateMany({
        where: { parentUnitId: id },
        data: { parentUnitId: null },
      });

      await tx.movement.deleteMany({
        where: { inventoryUnitId: id },
      });

      return tx.inventoryUnit.delete({
        where: { id },
        select: defaultSelect,
      });
    });
  },

  async count(filters = {}) {
    return prisma.inventoryUnit.count({ where: buildWhere(filters) });
  },

  async findMany(filters = {}, { page = 1, limit = 20 } = {}) {
    return prisma.inventoryUnit.findMany({
      where: buildWhere(filters),
      select: defaultSelect,
      skip: (page - 1) * limit,
      take: limit,
      orderBy: { createdAt: 'desc' },
    });
  },

  async findItemsWithAvailableStock() {
    const items = await prisma.item.findMany({
      where: { isDeleted: false },
      select: {
        id: true,
        code: true,
        name: true,
        minStock: true,
        unit: true,
        isConsumable: true,
        stock: true,
        _count: {
          select: {
            inventoryUnits: {
              where: { status: 'AVAILABLE' },
            },
          },
        },
      },
      orderBy: { code: 'asc' },
    });

    return items.map((item) => ({
      ...item,
      // RN-INV-06: el consumible se mide por cantidad; el serializable por unidades libres.
      availableStock: item.isConsumable ? item.stock : item._count.inventoryUnits,
      _count: undefined,
    }));
  },

  async findExistingSerialsByItemCode(itemCode) {
    const rows = await prisma.inventoryUnit.findMany({
      where: {
        serialNumber: { startsWith: `${itemCode}-` },
      },
      select: { serialNumber: true },
    });
    return rows.map((row) => row.serialNumber);
  },

  async findUnitsByIds(ids, { tx } = {}) {
    return (tx || prisma).inventoryUnit.findMany({
      where: { id: { in: ids } },
      select: defaultSelect,
    });
  },

  async findChildUnits(parentUnitId, { tx } = {}) {
    return (tx || prisma).inventoryUnit.findMany({
      where: { parentUnitId },
      select: defaultSelect,
    });
  },

  async updateParentUnit(unitId, parentUnitId, { tx } = {}) {
    return (tx || prisma).inventoryUnit.update({
      where: { id: unitId },
      data: { parentUnitId },
      select: defaultSelect,
    });
  },

  /** Compromisos vigentes (requestIds) por unidad para distinguir salida del conjunto vs pieza suelta. */
  async findActiveCommitmentRequestIds(unitIds) {
    if (!unitIds.length) return new Map();
    const rows = await prisma.requestItemUnit.findMany({
      where: {
        inventoryUnitId: { in: unitIds },
        returnedAt: null,
        lostAt: null,
        releasedAt: null,
        requestItem: {
          request: { status: { in: ACTIVE_COMMITMENT_STATUSES } },
        },
      },
      select: {
        inventoryUnitId: true,
        requestItem: { select: { requestId: true } },
      },
    });
    const byUnit = new Map();
    for (const row of rows) {
      const set = byUnit.get(row.inventoryUnitId) || new Set();
      set.add(row.requestItem.requestId);
      byUnit.set(row.inventoryUnitId, set);
    }
    return byUnit;
  },

  /** RN-INV-10: quién tiene la pieza que salió suelta (compromiso activo de una pieza). */
  async findLooseCommitment(parentUnitId, childItemId, excludeRequestIds = []) {
    return prisma.requestItemUnit.findFirst({
      where: {
        inventoryUnit: { parentUnitId, itemId: childItemId },
        returnedAt: null,
        lostAt: null,
        releasedAt: null,
        requestItem: {
          ...(excludeRequestIds.length ? { requestId: { notIn: excludeRequestIds } } : {}),
          request: { status: { in: ACTIVE_COMMITMENT_STATUSES } },
        },
      },
      include: {
        requestItem: {
          include: {
            request: {
              include: { requester: { select: { id: true, fullName: true, email: true } } },
            },
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });
  },

  /** Unidades activas de elementos compuestos (para la lista de conjuntos incompletos). */
  async findAllAssemblyUnits() {
    return prisma.inventoryUnit.findMany({
      where: {
        item: { components: { some: {} } },
        declaredLost: false,
        status: { not: 'DISPOSED' },
        physicalState: { not: 'DADO_DE_BAJA' },
      },
      select: defaultSelect,
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
  },

  async findItemComponents(itemId) {
    return prisma.itemComponent.findMany({
      where: { parentItemId: itemId },
      include: {
        childItem: {
          select: {
            id: true,
            code: true,
            name: true,
          },
        },
      },
    });
  },
};

function buildWhere(filters) {
  // AC-INV-09-7: una unidad declarada perdida sale del inventario activo.
  const where = filters.includeLost ? {} : { declaredLost: false };

  if (filters.itemId) where.itemId = filters.itemId;
  if (filters.environmentId) where.environmentId = filters.environmentId;
  if (filters.status) where.status = filters.status;
  if (filters.physicalState) where.physicalState = filters.physicalState;

  if (filters.search) {
    where.OR = [
      { serialNumber: { contains: filters.search } },
      { item: { name: { contains: filters.search } } },
    ];
  }

  return where;
}
