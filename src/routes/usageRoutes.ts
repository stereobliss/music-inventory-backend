import { Router, Request, Response, NextFunction } from 'express';
import { InternalUsage } from '../models/InternalUsage.js';
import { UsageReturn } from '../models/UsageReturn.js';
import { AdHocInstrument } from '../models/AdHocInstrument.js';
import {
  issueInstruments,
  returnInstruments,
  extendExpectedReturnDate,
  recordRentalPayment,
  updateRentalPayment,
  adjustRentalMonthDue,
  addRentalMonth,
  sendRentalReminder,
  getRentalDuesSummary,
  sendBulkRentalReminders,
  recordDepositDeduction,
  sendDepositDeductionNotice,
  activateContinuationMode,
  updateRentalAgreement,
  refundSecurityDeposit,
} from '../services/internalUsageService.js';
import { requireAuth } from '../middleware/auth.js';
import { requireRole } from '../middleware/rbac.js';
import { validate } from '../middleware/validate.js';
import {
  issueInternalUsageSchema,
  updateRentalAgreementSchema,
  returnInternalUsageSchema,
  extendUsageSchema,
  recordRentalPaymentSchema,
  updateRentalPaymentSchema,
  adjustRentalMonthDueSchema,
  addRentalMonthSchema,
  recordDepositDeductionSchema,
  sendDepositDeductionNoticeSchema,
  refundDepositSchema,
} from '../validators/index.js';
import { ROLES, USAGE_STATUSES } from '../config/constants.js';

const router = Router();

// List internal usage loans
router.get('/', requireAuth, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.max(1, Math.min(100, Number(req.query.limit) || 20));
    const skip = (page - 1) * limit;

    const query: any = {};
    if (req.query.status) {
      if (req.query.status === 'OVERDUE') {
        query.status = { $in: [USAGE_STATUSES.ACTIVE, USAGE_STATUSES.PARTIALLY_RETURNED] };
        query.expectedReturnDate = { $lt: new Date() };
      } else {
        query.status = req.query.status;
      }
    }

    if (req.query.search) {
      const searchRegex = new RegExp((req.query.search as string).trim(), 'i');
      query.$or = [{ issueReference: searchRegex }, { assignedPerson: searchRegex }];
    }

    const [usages, total] = await Promise.all([
      InternalUsage.find(query)
        .populate('location', 'name code')
        .populate('issuedBy', 'name email')
        .populate('items.product', 'name sku brand trackingMode color defaultSellingPrice purchaseCost')
        .populate('items.serializedItemId', 'assetId manufacturerSerial condition')
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      InternalUsage.countDocuments(query),
    ]);

    // Compute isOverdue flag dynamically
    const now = new Date();
    const enriched = usages.map((u) => ({
      ...u,
      isOverdue:
        u.status !== USAGE_STATUSES.RETURNED && new Date(u.expectedReturnDate) < now,
    }));

    res.json({
      success: true,
      data: {
        usages: enriched,
        pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
      },
    });
  } catch (err) {
    next(err);
  }
});

// Get rental dues summary and active dues list for notification center & dashboard
router.get(
  '/dues-summary',
  requireAuth,
  requireRole(ROLES.SUPER_ADMIN, ROLES.MANAGER),
  async (_req: Request, res: Response, next: NextFunction) => {
    try {
      const data = await getRentalDuesSummary();
      res.json({ success: true, data });
    } catch (err) {
      next(err);
    }
  }
);

// Dispatch batch reminders to overdue / due rentals
router.post(
  '/bulk-reminders',
  requireAuth,
  requireRole(ROLES.SUPER_ADMIN, ROLES.MANAGER),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const result = await sendBulkRentalReminders(req.body.usageIds, req.user!);
      res.json({ success: true, data: result });
    } catch (err) {
      next(err);
    }
  }
);

// ── Rental-only KPI stats (used exclusively by the Rent Instrument tab) ────────
// Returns all aggregated metrics for the rental section in one shot.
// This endpoint is intentionally separate from /reports/dashboard so that
// rental analytics live only inside the rental module — not on the CEO cockpit.
router.get('/stats', requireAuth, requireRole(ROLES.SUPER_ADMIN, ROLES.MANAGER), async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const now = new Date();

    const all = await InternalUsage.find({ isRental: true }).lean();

    const active    = all.filter(u => u.status !== USAGE_STATUSES.RETURNED);
    const returned  = all.filter(u => u.status === USAGE_STATUSES.RETURNED);
    const overdue   = active.filter(u => u.expectedReturnDate && new Date(u.expectedReturnDate) < now);
    const returning = active.filter(u => {
      if (!u.expectedReturnDate) return false;
      const daysLeft = (new Date(u.expectedReturnDate).getTime() - now.getTime()) / (1000 * 60 * 60 * 24);
      return daysLeft >= 0 && daysLeft <= 7;
    });

    const totalRentCollected   = all.reduce((s, u) => s + (u.totalRentPaid  || 0), 0);
    const totalRentPending     = active.reduce((s, u) => s + (u.totalRentDue  || 0), 0);
    const totalOverdueRent     = overdue.reduce((s, u) => s + (u.totalRentDue || 0), 0);

    // Deposits: use depositBalance when set, otherwise securityDeposit
    const depositsHeld = active
      .filter(u => u.depositRefundStatus !== 'REFUNDED')
      .reduce((s, u) => s + (typeof u.depositBalance === 'number' ? u.depositBalance : (u.securityDeposit || 0)), 0);

    const refundsPending = all
      .filter(u => u.depositRefundStatus !== 'REFUNDED' && (u.securityDeposit || 0) > 0)
      .reduce((s, u) => {
        const bal = typeof u.depositBalance === 'number' ? u.depositBalance : (u.securityDeposit || 0);
        return s + Math.max(0, bal);
      }, 0);

    // Fleet capex: cost of instruments currently out on rent
    let fleetCapex = 0;
    for (const u of active) {
      for (const item of u.items || []) {
        const prod = item.product as any;
        fleetCapex += (prod?.purchaseCost || item.adHocInstrumentEstimatedValue || 0);
      }
    }

    const allTimeCollected = all.reduce((s, u) => s + (u.totalRentPaid || 0), 0);
    const capexRecoveryPct = fleetCapex > 0
      ? Math.round((allTimeCollected / fleetCapex) * 100)
      : 100;

    res.json({
      success: true,
      data: {
        // Agreement counts
        totalAgreements:    all.length,
        activeAgreements:   active.length,
        returnedAgreements: returned.length,
        overdueAgreements:  overdue.length,
        returningThisWeek:  returning.length,

        // Money
        totalRentCollected,
        totalRentPending,
        totalOverdueRent,
        depositsHeld,
        refundsPending,

        // Fleet
        fleetCapex,
        capexRecoveryPct,
      },
    });
  } catch (err) {
    next(err);
  }
});

// Get internal usage by ID
router.get('/:id', requireAuth, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const usage = await InternalUsage.findById(req.params.id as string)
      .populate('location', 'name code')
      .populate('issuedBy', 'name email')
      .populate('items.product', 'name sku brand trackingMode color defaultSellingPrice purchaseCost')
      .populate('items.serializedItemId', 'assetId manufacturerSerial condition status')
      .populate('extensions.approvedBy', 'name email')
      .lean();

    res.json({ success: true, data: { usage } });
  } catch (err) {
    next(err);
  }
});

// Update rental agreement terms (tenure, rent, customer info, or settle remaining rent)
router.put(
  '/:id',
  requireAuth,
  requireRole(ROLES.SUPER_ADMIN, ROLES.MANAGER),
  validate(updateRentalAgreementSchema),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const usage = await updateRentalAgreement(req.params.id as string, req.body, req.user!);
      res.json({ success: true, data: { usage } });
    } catch (err) {
      next(err);
    }
  }
);

// Issue equipment for classes / practice / rehearsal
router.post(
  '/',
  requireAuth,
  requireRole(ROLES.SUPER_ADMIN, ROLES.MANAGER),
  validate(issueInternalUsageSchema),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const usage = await issueInstruments(req.body, req.user!);
      res.status(201).json({ success: true, data: { usage } });
    } catch (err) {
      next(err);
    }
  }
);

// Return equipment with condition inspection
router.post(
  '/:id/return',
  requireAuth,
  requireRole(ROLES.SUPER_ADMIN, ROLES.MANAGER),
  validate(returnInternalUsageSchema),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const result = await returnInstruments(req.params.id as string, req.body, req.user!);
      res.status(201).json({
        success: true,
        message: result.message || 'Equipment return completed successfully.',
        data: {
          return: result.return,
          usage: result.usage,
          emailSent: result.emailSent,
          recipient: result.recipient,
          provider: result.provider,
          message: result.message || 'Equipment return completed successfully.',
        },
      });
    } catch (err) {
      next(err);
    }
  }
);

// Extend return date
router.post(
  '/:id/extend',
  requireAuth,
  requireRole(ROLES.SUPER_ADMIN, ROLES.MANAGER),
  validate(extendUsageSchema),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const usage = await extendExpectedReturnDate(
        req.params.id as string,
        req.body.extendedDate,
        req.body.reason,
        req.user!,
        { addRentalMonths: req.body.addRentalMonths }
      );
      res.json({ success: true, data: { usage } });
    } catch (err) {
      next(err);
    }
  }
);

// List usage returns
router.get('/returns/all', requireAuth, async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const returns = await UsageReturn.find()
      .populate('internalUsage', 'issueReference assignedPerson')
      .populate('items.product', 'name sku brand')
      .populate('items.serializedItemId', 'assetId manufacturerSerial')
      .populate('receivedBy', 'name email')
      .sort({ createdAt: -1 })
      .lean();

    res.json({ success: true, data: { returns } });
  } catch (err) {
    next(err);
  }
});

// Record monthly rental payment
router.post(
  '/:id/payments',
  requireAuth,
  requireRole(ROLES.SUPER_ADMIN, ROLES.MANAGER),
  validate(recordRentalPaymentSchema),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const result = await recordRentalPayment(req.params.id as string, req.body, req.user!);
      res.json({
        success: true,
        message: result.message || `Rental payment of ₹${req.body.amount} recorded successfully.`,
        data: {
          usage: result.usage,
          emailSent: result.emailSent,
          recipient: result.recipient,
          provider: result.provider,
          message: result.message || `Rental payment of ₹${req.body.amount} recorded successfully.`,
        },
      });
    } catch (err) {
      next(err);
    }
  }
);

// Update specific rental payment / price / transaction reference
router.put(
  '/:id/payments/:paymentId',
  requireAuth,
  requireRole(ROLES.SUPER_ADMIN, ROLES.MANAGER),
  validate(updateRentalPaymentSchema),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const usage = await updateRentalPayment(
        req.params.id as string,
        req.params.paymentId as string,
        req.body,
        req.user!
      );
      res.json({ success: true, data: { usage } });
    } catch (err) {
      next(err);
    }
  }
);

// Adjust scheduled rent amount due for a specific month
router.put(
  '/:id/adjust-month-due',
  requireAuth,
  requireRole(ROLES.SUPER_ADMIN, ROLES.MANAGER),
  validate(adjustRentalMonthDueSchema),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const usage = await adjustRentalMonthDue(req.params.id as string, req.body, req.user!);
      res.json({ success: true, data: { usage } });
    } catch (err) {
      next(err);
    }
  }
);

// Add an additional month to the rental schedule
router.post(
  '/:id/add-month',
  requireAuth,
  requireRole(ROLES.SUPER_ADMIN, ROLES.MANAGER),
  validate(addRentalMonthSchema),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const usage = await addRentalMonth(req.params.id as string, req.body, req.user!);
      res.json({ success: true, data: { usage } });
    } catch (err) {
      next(err);
    }
  }
);

// Send rental / EMI payment / overdue email reminder
router.post(
  '/:id/send-reminder',
  requireAuth,
  requireRole(ROLES.SUPER_ADMIN, ROLES.MANAGER),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { InternalUsage } = await import('../models/InternalUsage.js');
      const usage = await InternalUsage.findById(req.params.id);
      if (usage) {
        const result = await sendRentalReminder(req.params.id as string, req.user!, {
          recipientEmail: req.body.recipientEmail,
          customNote: req.body.customNote,
        });
        return res.json({ success: true, data: result });
      }

      // Check if it's an EMI Sale
      const { Sale } = await import('../models/Sale.js');
      const sale = await Sale.findById(req.params.id);
      if (sale && sale.isEmi) {
        const { sendEmiReminder } = await import('../services/salesService.js');
        const result = await sendEmiReminder(req.params.id as string, req.user!, {
          recipientEmail: req.body.recipientEmail,
          customNote: req.body.customNote,
        });
        return res.json({ success: true, data: result });
      }

      return res.status(404).json({ success: false, message: 'Dues record not found.' });
    } catch (err) {
      next(err);
    }
  }
);

// Record monthly rent deduction from security deposit (deposit-mode rentals)
router.post(
  '/:id/deposit-deductions',
  requireAuth,
  requireRole(ROLES.SUPER_ADMIN, ROLES.MANAGER),
  validate(recordDepositDeductionSchema),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const usage = await recordDepositDeduction(req.params.id as string, req.body, req.user!);
      res.json({ success: true, data: { usage } });
    } catch (err) {
      next(err);
    }
  }
);

// Send deposit deduction notice email to customer (triggered from notification bell)
router.post(
  '/:id/deposit-deductions/:deductionId/send-notice',
  requireAuth,
  requireRole(ROLES.SUPER_ADMIN, ROLES.MANAGER),
  validate(sendDepositDeductionNoticeSchema),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const result = await sendDepositDeductionNotice(
        req.params.id as string,
        req.params.deductionId as string,
        req.user!,
        { recipientEmail: req.body.recipientEmail, customNote: req.body.customNote }
      );
      res.json({ success: true, data: result });
    } catch (err) {
      next(err);
    }
  }
);

// Explicitly activate continuation mode (e.g. when deposit is low/insufficient or customer chooses direct payments)
router.post(
  '/:id/activate-continuation',
  requireAuth,
  requireRole(ROLES.SUPER_ADMIN, ROLES.MANAGER),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const usage = await activateContinuationMode(req.params.id as string, req.body, req.user!);
      res.json({ success: true, data: { usage } });
    } catch (err) {
      next(err);
    }
  }
);

// Refund security deposit to customer (deductions, cash/upi/bank transfer disbursement)
router.post(
  '/:id/refund-deposit',
  requireAuth,
  requireRole(ROLES.SUPER_ADMIN, ROLES.MANAGER),
  validate(refundDepositSchema),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const result = await refundSecurityDeposit(req.params.id as string, req.body, req.user!);
      res.json({
        success: true,
        message: result.message || `Security deposit refund of ₹${req.body.refundAmount} processed successfully.`,
        data: {
          usage: result.usage,
          emailSent: result.emailSent,
          recipient: result.recipient,
          provider: result.provider,
          message: result.message || `Security deposit refund of ₹${req.body.refundAmount} processed successfully.`,
        },
      });
    } catch (err) {
      next(err);
    }
  }
);

// Manually resend Equipment Return Confirmation email to customer
router.post(
  '/:id/send-return-confirmation',
  requireAuth,
  requireRole(ROLES.SUPER_ADMIN, ROLES.MANAGER),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { InternalUsage } = await import('../models/InternalUsage.js');
      const { sendRentalReturnConfirmationEmail } = await import('../services/emailService.js');
      const usage = await InternalUsage.findById(req.params.id)
        .populate('items.product', 'name sku brand')
        .populate('items.serializedItemId', 'assetId manufacturerSerial');

      if (!usage) {
        return res.status(404).json({ success: false, message: 'Rental record not found.' });
      }

      const targetEmail = (req.body.recipientEmail || usage.customerEmail || '').trim();
      if (!targetEmail || !targetEmail.includes('@')) {
        return res.status(400).json({ success: false, message: 'Please provide a valid recipient email address.' });
      }

      if (!usage.customerEmail || usage.customerEmail !== targetEmail) {
        usage.customerEmail = targetEmail.toLowerCase();
        await usage.save();
      }

      const prodName = (usage.items[0]?.product as any)?.name || 'Musical Instrument';
      const assetId =
        (usage.items[0]?.serializedItemId as any)?.assetId ||
        (usage.items[0]?.serializedItemId as any)?.manufacturerSerial;

      const log = await sendRentalReturnConfirmationEmail({
        recipientEmail: targetEmail,
        customerName: usage.assignedPerson,
        customerContact: usage.assignedPersonContact,
        issueReference: usage.issueReference,
        returnReference: `RET-${usage.issueReference}`,
        productName: prodName,
        assetId,
        returnDate: usage.actualReturnDate || new Date(),
        returnedItemsCount: usage.items.reduce((acc, it) => acc + (it.quantityReturned || 1), 0),
        returnCondition: 'GOOD',
        inspectionOutcome: 'AVAILABLE',
        depositBalance: usage.depositBalance || 0,
        depositRefundStatus: usage.depositRefundStatus || 'REFUNDED',
        totalRentPaid: usage.totalRentPaid || 0,
        totalMonthsRented: usage.monthlyPayments?.length || 1,
        receivedBy: { name: req.user!.name, email: req.user!.email, role: req.user!.role },
        notes: req.body.customNote,
      });

      const returnMsg = `Return confirmation email dispatched to ${targetEmail}`;
      res.json({
        success: true,
        message: returnMsg,
        data: {
          log,
          recipient: targetEmail,
          provider: log?.provider || 'EMAIL',
          message: returnMsg,
        },
      });
    } catch (err) {
      next(err);
    }
  }
);

// Manually resend Security Deposit Refund Receipt email to customer
router.post(
  '/:id/send-refund-receipt',
  requireAuth,
  requireRole(ROLES.SUPER_ADMIN, ROLES.MANAGER),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { InternalUsage } = await import('../models/InternalUsage.js');
      const { sendDepositRefundReceiptEmail } = await import('../services/emailService.js');
      const usage = await InternalUsage.findById(req.params.id)
        .populate('items.product', 'name sku brand')
        .populate('items.serializedItemId', 'assetId manufacturerSerial');

      if (!usage) {
        return res.status(404).json({ success: false, message: 'Rental record not found.' });
      }

      const targetEmail = (req.body.recipientEmail || usage.customerEmail || '').trim();
      if (!targetEmail || !targetEmail.includes('@')) {
        return res.status(400).json({ success: false, message: 'Please provide a valid recipient email address.' });
      }

      if (!usage.customerEmail || usage.customerEmail !== targetEmail) {
        usage.customerEmail = targetEmail.toLowerCase();
        await usage.save();
      }

      const prodName = (usage.items[0]?.product as any)?.name || 'Musical Instrument';
      const assetId =
        (usage.items[0]?.serializedItemId as any)?.assetId ||
        (usage.items[0]?.serializedItemId as any)?.manufacturerSerial;

      const log = await sendDepositRefundReceiptEmail({
        recipientEmail: targetEmail,
        customerName: usage.assignedPerson,
        customerContact: usage.assignedPersonContact,
        issueReference: usage.issueReference,
        productName: prodName,
        assetId,
        initialDeposit: usage.securityDeposit || 0,
        refundAmount: usage.depositRefundedAmount || 0,
        deductionAmount: usage.depositRefundDeductionAmount || 0,
        deductionReason: usage.depositRefundDeductionReason,
        depositBalanceBefore: (usage.depositRefundedAmount || 0) + (usage.depositRefundDeductionAmount || 0),
        depositBalanceAfter: usage.depositBalance || 0,
        paymentMethod: usage.depositRefundMethod || 'UPI',
        transactionRef: usage.depositRefundTxnRef || `REFUND-${Date.now()}`,
        processedAt: usage.depositRefundedAt || new Date(),
        processedBy: { name: req.user!.name, email: req.user!.email, role: req.user!.role },
        notes: req.body.customNote || usage.depositRefundNotes,
      });

      const refundMsg = `Deposit refund receipt email dispatched to ${targetEmail}`;
      res.json({
        success: true,
        message: refundMsg,
        data: {
          log,
          recipient: targetEmail,
          provider: log?.provider || 'EMAIL',
          message: refundMsg,
        },
      });
    } catch (err) {
      next(err);
    }
  }
);

// ── Delete rental agreement (SuperAdmin only — for testing / data cleanup) ────
router.delete(
  '/:id',
  requireAuth,
  requireRole(ROLES.SUPER_ADMIN),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const usage = await InternalUsage.findById(req.params.id);
      if (!usage) {
        return res.status(404).json({ success: false, message: 'Rental agreement not found.' });
      }
      await InternalUsage.findByIdAndDelete(req.params.id);
      res.json({ success: true, message: `Rental agreement ${usage.issueReference} deleted.` });
    } catch (err) {
      next(err);
    }
  }
);

// ── Ad-Hoc Instruments ────────────────────────────────────────────────────────
// Completely separate from stock inventory — no onHand counts, no COGS.

// List all saved ad-hoc instruments (for suggestions in the rental form dropdown)
router.get(
  '/adhoc-instruments',
  requireAuth,
  async (_req: Request, res: Response, next: NextFunction) => {
    try {
      const instruments = await AdHocInstrument.find()
        .sort({ name: 1 })
        .lean();
      res.json({ success: true, data: { instruments } });
    } catch (err) {
      next(err);
    }
  }
);

// Save a new ad-hoc instrument for future re-use
router.post(
  '/adhoc-instruments',
  requireAuth,
  requireRole(ROLES.SUPER_ADMIN, ROLES.MANAGER),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { name, brand, category, serialNumber, description, estimatedValue, notes } = req.body;
      if (!name || !String(name).trim()) {
        return res.status(400).json({ success: false, message: 'Instrument name is required.' });
      }
      const instrument = await AdHocInstrument.create({
        name: String(name).trim(),
        brand: brand?.trim() || undefined,
        category: category?.trim() || undefined,
        serialNumber: serialNumber?.trim() || undefined,
        description: description?.trim() || undefined,
        estimatedValue: estimatedValue != null ? Number(estimatedValue) : undefined,
        notes: notes?.trim() || undefined,
      });
      res.status(201).json({ success: true, data: { instrument } });
    } catch (err) {
      next(err);
    }
  }
);

export default router;
