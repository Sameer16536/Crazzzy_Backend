import express from 'express';
import multer from 'multer';
import { authenticate, optionalAuthenticate } from '../middlewares/authMiddleware';
import {
  getBuilderBootstrap,
  getBuilderCategories,
  getBuilderDesigns,
  getAddonRecommendations,
  uploadCustomArtwork,
  validateConfiguration,
  quoteConfiguration,
  saveConfiguration,
  getConfigurationById,
  updateConfigurationById,
  approveOrderProductionAdjustment,
} from '../controllers/builderController';

const router = express.Router();

// Dedicated upload handler allowing up to 35MB buffer (actual rule limit enforced per config)
const builderUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 35 * 1024 * 1024 },
});

router.get('/bootstrap', getBuilderBootstrap);
router.get('/categories', getBuilderCategories);
router.get('/designs', getBuilderDesigns);
router.get('/addons/recommendations', getAddonRecommendations);

router.post('/uploads', optionalAuthenticate, builderUpload.single('artwork'), uploadCustomArtwork);
router.post('/validate', optionalAuthenticate, validateConfiguration);
router.post('/quote', optionalAuthenticate, quoteConfiguration);
router.post('/configurations', optionalAuthenticate, saveConfiguration);
router.get('/configurations/:id', optionalAuthenticate, getConfigurationById);
router.put('/configurations/:id', optionalAuthenticate, updateConfigurationById);

router.post('/orders/:orderId/approve-production', authenticate, approveOrderProductionAdjustment);

export default router;
