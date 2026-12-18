import { Router } from 'express';
import { inventoryController } from '../controllers/inventory.controller.js';
import { authenticate } from '../middlewares/auth.js';
import { authorize } from '../middlewares/role.js';
import { validateBody, validateRequest } from '../middlewares/validateRequest.js';
import {
  createInventorySchema,
  updateInventorySchema,
  inventoryIdParamSchema,
  listInventoryQuerySchema,
  assemblySchema,
  incompleteAssembliesQuerySchema,
  disposeInventorySchema,
} from '../validations/inventory.validation.js';

const router = Router();

const readAccess = [authenticate, authorize('ADMIN', 'INSTRUCTOR')];
const writeAccess = [authenticate, authorize('ADMIN')];

router.get('/low-stock', ...readAccess, inventoryController.lowStock);
// RN-INV-10: conjuntos funcionalmente incompletos (antes de /:id).
router.get(
  '/incomplete-assemblies',
  ...writeAccess,
  validateRequest(incompleteAssembliesQuerySchema),
  inventoryController.incompleteAssemblies
);
router.get('/', ...readAccess, validateRequest(listInventoryQuerySchema), inventoryController.list);
router.get(
  '/:id',
  ...readAccess,
  validateRequest(inventoryIdParamSchema),
  inventoryController.getById
);
router.post('/', ...writeAccess, validateBody(createInventorySchema), inventoryController.create);
router.put(
  '/:id',
  ...writeAccess,
  validateRequest(inventoryIdParamSchema),
  validateBody(updateInventorySchema),
  inventoryController.update
);
router.post(
  '/:id/restore',
  ...writeAccess,
  validateRequest(inventoryIdParamSchema),
  inventoryController.restore
);
router.delete(
  '/:id/hard',
  ...writeAccess,
  validateRequest(inventoryIdParamSchema),
  inventoryController.hardRemove
);
router.delete(
  '/:id',
  ...writeAccess,
  validateRequest(inventoryIdParamSchema),
  validateBody(disposeInventorySchema),
  inventoryController.remove
);
router.get(
  '/:id/detail',
  ...readAccess,
  validateRequest(inventoryIdParamSchema),
  inventoryController.detail
);
router.post(
  '/:id/assemble',
  ...writeAccess,
  validateRequest(inventoryIdParamSchema),
  validateBody(assemblySchema),
  inventoryController.assemble
);
router.post(
  '/:id/disassemble',
  ...writeAccess,
  validateRequest(inventoryIdParamSchema),
  validateBody(assemblySchema),
  inventoryController.disassemble
);

export default router;
