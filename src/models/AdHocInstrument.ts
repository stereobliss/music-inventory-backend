/**
 * AdHocInstrument — a separate collection for instruments rented out that are
 * NOT part of the main product catalog (stock inventory).
 *
 * Separation of concerns:
 *  - Products collection  → store-owned stock (tracked, valued, affects dashboards)
 *  - AdHocInstrument      → customer-owned / externally-sourced instruments that
 *                           the store is renting on behalf of, or instruments not
 *                           formally catalogued. No stock counts, no COGS tracking.
 */
import mongoose, { Schema, Document } from 'mongoose';

export interface IAdHocInstrument extends Document {
  name: string;
  brand?: string;
  category?: string;
  serialNumber?: string;
  description?: string;
  estimatedValue?: number;
  notes?: string;
  createdAt: Date;
  updatedAt: Date;
}

const AdHocInstrumentSchema = new Schema<IAdHocInstrument>(
  {
    name: { type: String, required: true, trim: true },
    brand: { type: String, trim: true },
    category: { type: String, trim: true },
    serialNumber: { type: String, trim: true },
    description: { type: String, trim: true },
    estimatedValue: { type: Number, min: 0 },
    notes: { type: String, trim: true },
  },
  { timestamps: true }
);

AdHocInstrumentSchema.index({ name: 'text', brand: 'text', category: 'text' });
AdHocInstrumentSchema.index({ name: 1 });

export const AdHocInstrument = mongoose.model<IAdHocInstrument>(
  'AdHocInstrument',
  AdHocInstrumentSchema
);
