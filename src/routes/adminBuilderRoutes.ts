import express from 'express';
import multer from 'multer';
import { authenticate, requireAdmin } from '../middlewares/authMiddleware';
import {
  listAdminBuilderProducts,
  createOrUpdateBuilderProduct,
  upsertBuilderMockup,
  deleteBuilderMockup,
  bulkUpsertBuilderVariants,
  listAdminColors,
  createAdminColor,
  updateAdminColor,
  deleteAdminColor,
  listAdminSizes,
  createAdminSize,
  updateAdminSize,
  deleteAdminSize,
  listAdminDesignCategories,
  createAdminDesignCategory,
  updateAdminDesignCategory,
  archiveAdminDesignCategory,
  deleteAdminDesignCategory,
  reorderAdminDesignCategories,
  createAdminDesignTag,
  deleteAdminDesignTag,
  listAdminDesigns,
  createAdminDesign,
  updateAdminDesign,
  deleteAdminDesign,
  batchUpdateDesigns,
  bulkCsvImportDesigns,
  listAdminAddons,
  createAdminAddon,
  updateAdminAddon,
  deleteAdminAddon,
  listAdminPrintZones,
  upsertPrintZone,
  deletePrintZone,
  getAdminBuilderConfigs,
  upsertAdminBuilderConfig,
  recomputeDesignRankings,
  downloadProductionUpload,
  getAdminUploadStats,
  runAdminUploadCleanup,
  flagSnapshotProductionAdjustment,
} from '../controllers/adminBuilderController';

const router = express.Router();

router.use(authenticate, requireAdmin);

const adminUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 65 * 1024 * 1024 },
});

// Products, Mockups & Variants
router.get('/products', listAdminBuilderProducts);
router.post('/products', createOrUpdateBuilderProduct);
router.put('/products/:id', createOrUpdateBuilderProduct);
router.post('/products/:id/mockups', adminUpload.single('image'), upsertBuilderMockup);
router.delete('/mockups/:mockupId', deleteBuilderMockup);
router.put('/products/:id/variants', bulkUpsertBuilderVariants);

// Colors
router.get('/colors', listAdminColors);
router.post('/colors', createAdminColor);
router.put('/colors/:id', updateAdminColor);
router.delete('/colors/:id', deleteAdminColor);

// Sizes
router.get('/sizes', listAdminSizes);
router.post('/sizes', createAdminSize);
router.put('/sizes/:id', updateAdminSize);
router.delete('/sizes/:id', deleteAdminSize);

// Categories & Tags
router.get('/categories', listAdminDesignCategories);
router.post('/categories', adminUpload.single('thumbnail'), createAdminDesignCategory);
router.put('/categories/reorder', reorderAdminDesignCategories);
router.put('/categories/:id', adminUpload.single('thumbnail'), updateAdminDesignCategory);
router.patch('/categories/:id/archive', archiveAdminDesignCategory);
router.delete('/categories/:id', deleteAdminDesignCategory);
router.post('/tags', createAdminDesignTag);
router.delete('/tags/:id', deleteAdminDesignTag);

// Designs & Bulk Ops
router.get('/designs', listAdminDesigns);
router.post('/designs', adminUpload.single('artwork'), createAdminDesign);
router.put('/designs/:id', adminUpload.single('artwork'), updateAdminDesign);
router.delete('/designs/:id', deleteAdminDesign);
router.post('/designs/batch-update', batchUpdateDesigns);
router.post('/designs/bulk-csv', adminUpload.array('files', 100), bulkCsvImportDesigns);

// Add-ons
router.get('/addons', listAdminAddons);
router.post('/addons', adminUpload.single('artwork'), createAdminAddon);
router.put('/addons/:id', adminUpload.single('artwork'), updateAdminAddon);
router.delete('/addons/:id', deleteAdminAddon);

// Print Zones & Config
router.get('/print-zones', listAdminPrintZones);
router.post('/print-zones', upsertPrintZone);
router.put('/print-zones/:id', upsertPrintZone);
router.delete('/print-zones/:id', deletePrintZone);
router.get('/config', getAdminBuilderConfigs);
router.put('/config', upsertAdminBuilderConfig);

// Rankings & Order Production
router.post('/rankings/recompute', recomputeDesignRankings);
router.get('/uploads/stats', getAdminUploadStats);
router.post('/uploads/cleanup', runAdminUploadCleanup);
router.get('/uploads/:id/production', downloadProductionUpload);
router.patch('/snapshots/:snapshotId/production-flag', flagSnapshotProductionAdjustment);

export default router;
