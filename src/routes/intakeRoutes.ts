import { Router, Request, Response, NextFunction } from 'express';
import { Purchase } from '../models/Purchase.js';
import { PurchaseReceipt } from '../models/PurchaseReceipt.js';
import { Product } from '../models/Product.js';
import { StockMovement } from '../models/StockMovement.js';
import { createPurchase, receivePurchase, quickReceiveStock } from '../services/purchaseService.js';
import { logAudit } from '../services/auditService.js';
import { withTransaction } from '../config/db.js';
import { requireAuth } from '../middleware/auth.js';
import { requireRole } from '../middleware/rbac.js';
import { validate } from '../middleware/validate.js';
import { createPurchaseSchema, receivePurchaseSchema } from '../validators/index.js';
import { ROLES, MOVEMENT_TYPES } from '../config/constants.js';
import { AppError } from '../middleware/errorHandler.js';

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

// Update a receipt (SuperAdmin only) — corrects notes, invoice ref, unit costs, selling prices,
// and quantities. Quantity changes are applied atomically via stock movements.
router.patch(
  '/receipts/:id',
  requireAuth,
  requireRole(ROLES.SUPER_ADMIN),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { notes, invoiceReference, lineItems } = req.body;

      const receipt = await PurchaseReceipt.findById(req.params.id)
        .populate('lineItems.product', 'name sku purchaseCost defaultSellingPrice stockQuantity locationStock')
        .populate('purchase')
        .populate('destinationLocation');

      if (!receipt) {
        return res.status(404).json({ success: false, message: 'Receipt not found.' });
      }

      // Pre-flight check: would any quantity reduction push a product below 0?
      if (Array.isArray(lineItems)) {
        for (const edit of lineItems) {
          if (typeof edit.quantityReceived !== 'number') continue;
          const line = receipt.lineItems.find(
            (l) => l.product.toString() === String(edit.product)
          );
          if (!line) continue;

          const delta = edit.quantityReceived - line.quantityReceived;
          if (delta === 0) continue;

          const prod = await Product.findById(edit.product);
          if (!prod) continue;

          const newOnHand = (prod.stockQuantity?.onHand || 0) + delta;
          if (newOnHand < 0) {
            return res.status(400).json({
              success: false,
              message: `Cannot reduce quantity for "${prod.name}": only ${prod.stockQuantity?.onHand ?? 0} units on hand. Reducing by ${Math.abs(delta)} would go negative.`,
            });
          }
        }
      }

      await withTransaction(async (session) => {
        // Apply notes
        if (notes !== undefined) receipt.notes = String(notes).trim() || undefined;

        // Apply line item changes
        if (Array.isArray(lineItems)) {
          for (const edit of lineItems) {
            const line = receipt.lineItems.find(
              (l) => l.product.toString() === String(edit.product)
            );
            if (!line) continue;

            // Unit cost correction
            if (typeof edit.unitCost === 'number' && edit.unitCost >= 0) {
              line.unitCost = edit.unitCost;
              await Product.findByIdAndUpdate(
                edit.product,
                { $set: { purchaseCost: edit.unitCost } },
                { session }
              );
            }

            // Selling price correction
            if (typeof edit.sellingPrice === 'number' && edit.sellingPrice >= 0) {
              await Product.findByIdAndUpdate(
                edit.product,
                { $set: { defaultSellingPrice: edit.sellingPrice } },
                { session }
              );
            }

            // Quantity correction — requires stock adjustment
            if (typeof edit.quantityReceived === 'number' && edit.quantityReceived >= 1 && edit.quantityReceived !== line.quantityReceived) {
              const delta = edit.quantityReceived - line.quantityReceived;

              // Update product onHand atomically
              await Product.findByIdAndUpdate(
                edit.product,
                { $inc: { 'stockQuantity.onHand': delta } },
                { session }
              );

              // Also adjust location-level stock if tracked
              const locId = (receipt.destinationLocation as any)?._id || receipt.destinationLocation;
              if (locId) {
                await Product.findOneAndUpdate(
                  { _id: edit.product, 'locationStock.location': locId },
                  { $inc: { 'locationStock.$.onHand': delta } },
                  { session }
                );
              }

              // Create reversing/adjusting stock movement for the audit ledger
              await StockMovement.create(
                [{
                  product: edit.product,
                  location: locId || receipt.destinationLocation,
                  movementType: MOVEMENT_TYPES.MANUAL_ADJUSTMENT,
                  quantityDelta: delta,
                  sourceStatus: 'AVAILABLE',
                  destinationStatus: 'AVAILABLE',
                  transactionRef: receipt.receiptNumber,
                  transactionModel: 'PurchaseReceipt',
                  reason: `SuperAdmin receipt correction: quantity adjusted from ${line.quantityReceived} to ${edit.quantityReceived}`,
                  performedBy: req.user!.id,
                }],
                { session }
              );

              // Update the receipt line
              line.quantityReceived = edit.quantityReceived;

              // Sync the linked Purchase line too
              if (receipt.purchase) {
                await Purchase.findOneAndUpdate(
                  { _id: receipt.purchase, 'lineItems.product': edit.product },
                  {
                    $set: {
                      'lineItems.$.quantityReceived': edit.quantityReceived,
                      'lineItems.$.quantityOrdered': edit.quantityReceived,
                    },
                  },
                  { session }
                );
              }
            }
          }
        }

        await receipt.save({ session });

        // Update invoiceReference on the linked Purchase
        if (invoiceReference !== undefined && receipt.purchase) {
          await Purchase.findByIdAndUpdate(
            receipt.purchase,
            { $set: { invoiceReference: String(invoiceReference).trim() || undefined } },
            { session }
          );
        }

        await logAudit({
          actor: req.user!,
          action: 'UPDATE_RECEIPT',
          entityType: 'PurchaseReceipt',
          entityId: receipt._id.toString(),
          afterState: { receiptNumber: receipt.receiptNumber, notes, invoiceReference },
          reason: `SuperAdmin corrected receipt ${receipt.receiptNumber}`,
        });
      });

      const updated = await PurchaseReceipt.findById(receipt._id)
        .populate('purchase', 'purchaseOrderNumber invoiceReference')
        .populate('destinationLocation', 'name code')
        .populate('lineItems.product', 'name sku brand')
        .populate('receivedBy', 'name email')
        .lean();

      res.json({ success: true, data: { receipt: updated } });
    } catch (err) {
      next(err);
    }
  }
);

// Delete a receipt (SuperAdmin only) — fully reverses all stock, removes all linked documents.
// Guards against reversal pushing onHand negative (e.g. if stock was already sold).
router.delete(
  '/receipts/:id',
  requireAuth,
  requireRole(ROLES.SUPER_ADMIN),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const receipt = await PurchaseReceipt.findById(req.params.id)
        .populate('lineItems.product', 'name sku stockQuantity locationStock')
        .populate('destinationLocation')
        .populate('purchase');

      if (!receipt) {
        return res.status(404).json({ success: false, message: 'Receipt not found.' });
      }

      // Pre-flight: check that reversing each line won't push onHand negative
      for (const line of receipt.lineItems) {
        const prod = await Product.findById(line.product);
        if (!prod) continue;
        const afterReversal = (prod.stockQuantity?.onHand || 0) - line.quantityReceived;
        if (afterReversal < 0) {
          return res.status(400).json({
            success: false,
            message: `Cannot delete: reversing "${prod.name}" (${line.quantityReceived} units) would push stock to ${afterReversal}. That stock has already been sold or moved. Correct the downstream records first.`,
          });
        }
      }

      const receiptNumber = receipt.receiptNumber;

      await withTransaction(async (session) => {
        // Reverse stock for every line
        for (const line of receipt.lineItems) {
          const locId = (receipt.destinationLocation as any)?._id || receipt.destinationLocation;

          // Decrement product onHand
          await Product.findByIdAndUpdate(
            line.product,
            { $inc: { 'stockQuantity.onHand': -line.quantityReceived } },
            { session }
          );

          // Decrement location-level stock
          if (locId) {
            await Product.findOneAndUpdate(
              { _id: line.product, 'locationStock.location': locId },
              { $inc: { 'locationStock.$.onHand': -line.quantityReceived } },
              { session }
            );
          }

          // Reversing stock movement for the audit ledger
          await StockMovement.create(
            [{
              product: line.product,
              location: locId || receipt.destinationLocation,
              movementType: MOVEMENT_TYPES.MANUAL_ADJUSTMENT,
              quantityDelta: -line.quantityReceived,
              sourceStatus: 'AVAILABLE',
              destinationStatus: 'NONE',
              transactionRef: receiptNumber,
              transactionModel: 'PurchaseReceipt',
              reason: `SuperAdmin deleted receipt ${receiptNumber} — stock reversal`,
              performedBy: req.user!.id,
            }],
            { session }
          );
        }

        // Remove the original intake stock movements for this receipt
        await StockMovement.deleteMany(
          { transactionRef: receiptNumber, transactionModel: 'PurchaseReceipt', movementType: MOVEMENT_TYPES.PURCHASE_RECEIPT },
          { session: session ?? undefined }
        );

        // Delete PurchaseReceipt
        await PurchaseReceipt.findByIdAndDelete(receipt._id, { session: session ?? undefined });

        // Delete the linked Purchase document
        if (receipt.purchase) {
          await Purchase.findByIdAndDelete((receipt.purchase as any)._id || receipt.purchase, { session: session ?? undefined });
        }

        await logAudit({
          actor: req.user!,
          action: 'DELETE_RECEIPT',
          entityType: 'PurchaseReceipt',
          entityId: receipt._id.toString(),
          beforeState: { receiptNumber, lineCount: receipt.lineItems.length },
          afterState: null,
          reason: `SuperAdmin permanently deleted receipt ${receiptNumber} and reversed all stock`,
        });
      });

      res.json({ success: true, message: `Receipt ${receiptNumber} deleted and all stock reversed.` });
    } catch (err) {
      next(err);
    }
  }
);

export default router;
