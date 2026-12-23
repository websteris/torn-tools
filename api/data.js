/**
 * @module DataRoutes
 * @description API routes for accessing Torn data
 */

const express = require('express');
const router = express.Router();
const dataService = require('../services/data/data-service');
const { authenticate } = require('../middleware/auth');
const { validate } = require('../middleware/validate');
const { schemas } = require('./schemas');

// The schema accepts "bars, travel"; Torn does not know a selection " travel".
const parseSelections = (value) => [...new Set(value.split(',').map((s) => s.trim()))];

/**
 * Get user data
 * GET /api/data/user
 */
router.get('/user', authenticate, validate({ query: schemas.dataQuery }), async (req, res, next) => {
  try {
    const userId = req.user.id;
    const tornId = req.user.torn_id;
    const selections = req.query.selections 
      ? parseSelections(req.query.selections) 
      : ['profile', 'bars', 'cooldowns'];
    
    const bypassCache = req.query.bypass === 'true';
    
    const userData = await dataService.getUserData(userId, tornId, selections, { bypassCache });
    
    res.json({
      success: true,
      data: userData
    });
  } catch (error) {
    return next(error);
  }
});

/**
 * Get faction data
 * GET /api/data/faction/:factionId
 */
router.get('/faction/:factionId', authenticate, validate({ params: schemas.factionIdParam, query: schemas.dataQuery }), async (req, res, next) => {
  try {
    const userId = req.user.id;
    const factionId = req.params.factionId;
    const selections = req.query.selections 
      ? parseSelections(req.query.selections) 
      : ['basic'];
    
    const bypassCache = req.query.bypass === 'true';
    
    const factionData = await dataService.getFactionData(factionId, selections, { 
      bypassCache,
      userId 
    });
    
    res.json({
      success: true,
      data: factionData
    });
  } catch (error) {
    return next(error);
  }
});

/**
 * Get Torn data
 * GET /api/data/torn
 */
router.get('/torn', authenticate, validate({ query: schemas.dataQuery }), async (req, res, next) => {
  try {
    const userId = req.user.id;
    const selections = req.query.selections 
      ? parseSelections(req.query.selections) 
      : ['items', 'stats'];
    
    const bypassCache = req.query.bypass === 'true';
    
    const tornData = await dataService.getTornData(selections, { 
      bypassCache,
      userId 
    });
    
    res.json({
      success: true,
      data: tornData
    });
  } catch (error) {
    return next(error);
  }
});

module.exports = router;
