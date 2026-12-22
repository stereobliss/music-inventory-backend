import { Router, Request, Response, NextFunction } from 'express';
import { Purchase } from '../models/Purchase.js';
import { PurchaseReceipt } from '../models/PurchaseReceipt.js';
import { createPurchase, receivePurchase, quickReceiveStock } from '../services/purchaseService.js';
import { requireAuth } from '../middleware/auth.js';
import { requireRole } from '../middleware/rbac.js';
import { validate } from '../middleware/validate.js';
import { createPurchaseSchema, receivePurchaseSchema } from '../validators/index.js';
import { ROLES } from '../config/constants.js';

const router = Router();

// Direct / Quick Stock Intake
router.post(
  '/quick-receive',
  requireAuth,
  requireRole(ROLES.SUPER_ADMIN, ROLES.MANAGER),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const result = await quickReceiveStock(req.body, req.user!);
      res.status(201).json({ success: true, data: result });
    } catch (err) {
      next(err);
    }
  }
);

// List purchases
router.get('/', requireAuth, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const purchases = await Purchase.find()
      .populate('supplier', 'name contactPerson phone')
      .populate('destinationLocation', 'name code')
      .populate('lineItems.product', 'name sku brand')
      .populate('createdBy', 'name email')
      .sort({ createdAt: -1 })
      .lean();

    res.json({ success: true, data: { purchases } });
  } catch (err) {
    next(err);
  }
});

// Get purchase by ID
router.get('/:id', requireAuth, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const purchase = await Purchase.findById(req.params.id)
      .populate('supplier', 'name contactPerson email phone address')
      .populate('destinationLocation', 'name code')
      .populate('lineItems.product', 'name sku brand trackingMode purchaseCost')
      .populate('createdBy', 'name email')
      .lean();

    res.json({ success: true, data: { purchase } });
  } catch (err) {
    next(err);
  }
});

// Create purchase order
router.post(
  '/',
  requireAuth,
  requireRole(ROLES.SUPER_ADMIN, ROLES.MANAGER),
  validate(createPurchaseSchema),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const purchase = await createPurchase(req.body, req.user!);
      res.status(201).json({ success: true, data: { purchase } });
    } catch (err) {
      next(err);
    }
  }
);

// Receive goods against purchase order
router.post(
  '/:id/receive',
  requireAuth,
  requireRole(ROLES.SUPER_ADMIN, ROLES.MANAGER),
  validate(receivePurchaseSchema),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const receipt = await receivePurchase(req.params.id as string, req.body, req.user!);
      res.status(201).json({ success: true, data: { receipt } });
    } catch (err) {
      next(err);
    }
  }
);

// List receipts
router.get('/receipts/all', requireAuth, async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const receipts = await PurchaseReceipt.find()
      .populate('purchase', 'purchaseOrderNumber invoiceReference')
      .populate('destinationLocation', 'name code')
      .populate('lineItems.product', 'name sku brand trackingMode')
      .populate('receivedBy', 'name email')
      .sort({ createdAt: -1 })
      .lean();

    res.json({ success: true, data: { receipts } });
  } catch (err) {
    next(err);
  }
});

// Update a receipt (SuperAdmin only) — corrects notes, invoice ref, unit costs, selling prices
// Quantity is intentionally not editable here — that would require reversing/re-applying stock counts.
router.patch(
  '/receipts/:id',
  requireAuth,
  requireRole(ROLES.SUPER_ADMIN),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { notes, invoiceReference, lineItems } = req.body;

      const receipt = await PurchaseReceipt.findById(req.params.id)
        .populate('lineItems.product', 'name sku purchaseCost defaultSellingPrice')
        .populate('purchase');
      if (!receipt) {
        return res.status(404).json({ success: false, message: 'Receipt not found.' });
      }

      // Update notes on the receipt
      if (notes !== undefined) receipt.notes = String(notes).trim() || undefined;

      // Update unit costs on each line item (and sync to the product's current purchaseCost)
      if (Array.isArray(lineItems)) {
        for (const edit of lineItems) {
          const line = receipt.lineItems.find(
            (l) => l.product.toString() === String(edit.product)
          );
          if (!line) continue;

          if (typeof edit.unitCost === 'number' && edit.unitCost >= 0) {
            line.unitCost = edit.unitCost;
            // Sync to product so future COGS calculations use the corrected cost
            await (await import('../models/Product.js')).Product.findByIdAndUpdate(
              edit.product,
              { $set: { purchaseCost: edit.unitCost } }
            );
          }
          if (typeof edit.sellingPrice === 'number' && edit.sellingPrice >= 0) {
            // Sync selling price to product
            await (await import('../models/Product.js')).Product.findByIdAndUpdate(
              edit.product,
              { $set: { defaultSellingPrice: edit.sellingPrice } }
            );
          }
        }
      }

      await receipt.save();

      // Also update invoiceReference on the linked Purchase doc
      if (invoiceReference !== undefined && receipt.purchase) {
        await (await import('../models/Purchase.js')).Purchase.findByIdAndUpdate(
          receipt.purchase,
          { $set: { invoiceReference: String(invoiceReference).trim() || undefined } }
        );
      }

      const updated = await PurchaseReceipt.findById(receipt._id)
        .populate('purchase', 'purchaseOrderNumber invoiceReference')
        .populate('destinationLocation', 'name code')
        .populate('lineItems.product', 'name sku brand trackingMode')
        .populate('receivedBy', 'name email')
        .lean();

      res.json({ success: true, data: { receipt: updated } });
    } catch (err) {
      next(err);
    }
  }
);

export default router;
