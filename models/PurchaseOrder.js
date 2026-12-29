const   { Schema, model } = require('mongoose');
const timestamps = require('timestamp');
const  User = require('./users_');
const { CURRENCY_CODES, DEFAULT_CURRENCY } = require('../constants/currency.constants');

const PurchaseOrderSchema = new Schema({
  orderNumber: { type: String, unique: true, default: () => `PO-${Date.now()}` },
  Title:{type:String,required:false},
  Approvals: [{
    admin: String,     
    status: String,  
    comment:String,
    role:String, 
    signature:{type:Schema.Types.ObjectId, ref:"signatures"}, 
    timestamp: {        // When the action occurred
      type: Date,
      default: Date.now
    }
  }],
  PendingApprovals: [
  {
    Reviewer: { type: Schema.Types.ObjectId, ref: "user", required: false },
    // 1 department, 2 company-wide, 3-6 extra steps (see services/approvalSteps.service.js)
    Level: { type: Number, enum: [1, 2, 3, 4, 5, 6], required: false }
  }
  ],
  products: [{name: { type: String },
  quantity:{ type:Number },
  price: { type: Number },

  }],
  // Currency every product price is in (see constants/currency.constants.js).
  // Orders saved before this field existed have none and are naira.
  currency: { type: String, enum: CURRENCY_CODES, default: DEFAULT_CURRENCY },
  // Naira per 1 unit of `currency`, copied from that day's rate when the order
  // was created and then kept, so the order's naira value never changes with
  // later rates. 1 for naira. Null only if no rate could be found at creation;
  // the daily exchange-rate check fills it in (services/exchangeRate.service.js).
  nairaRate: { type: Number, default: null, min: 0 },
  staff: {
    type: Schema.Types.ObjectId,
    ref: 'user',
    
  },
  fileRefs:{
    type:Schema.Types.ObjectId,
    ref:"File"

  }
  ,
  EditedBy:{
    type:Schema.Types.ObjectId,
    ref:"user"
  },
  filenames:{type:[String],default:[]},
  supplier: { type: String,  required: false },
  role:{type:String},
  status: { type: String, enum: ["Pending", "Approved", "Completed", "Rejected","More Information", "Awaiting Funding"], default: "Pending" },
  urgency:{type:String, enum:["VeryUrgent","Urgent","NotUrgent"],default:"NotUrgent"},
  staffResponse:
    [{      
      admin:String,
      message:String,
      timestamps:{
        type:Date,
        default:Date
      }
     }]
  ,
  targetDepartment:{type:String},
  remarks:{type:String,required:true},
  escalated:{ type: Boolean, default: false },
  escalatedAt:{ type: Date },
  payment: {
    status:    { type: String, enum: ['unpaid', 'pending', 'paid', 'failed'], default: 'unpaid' },
    reference: { type: String },
    amount:    { type: Number },
    channel:   { type: String },
    paidAt:    { type: Date },
    paidBy:    { type: Schema.Types.ObjectId, ref: 'user' },
  },
  // Maintenance purchase orders (e.g. waste-management asset maintenance).
  // When such an order is fully approved, its total is added to the matching
  // asset sub-category's expenditure (see models/AssetExpenditure.js).
  isMaintenance:                 { type: Boolean, default: false },
  assetCategory:                 { type: String },   // e.g. 'waste_management'
  assetSubCategory:              { type: String },   // chosen asset sub-category
  maintenanceExpenditureApplied: { type: Boolean, default: false },

  // ── Duplicate-submission protection (see services/orderDedupe.service.js) ──
  // Client-generated key per submission attempt (Idempotency-Key header).
  // Unique + sparse so concurrent retries of the same attempt can't both save.
  idempotencyKey:        { type: String, index: { unique: true, sparse: true } },
  // sha256 of staff + supplier + Title + products; used to find "same content".
  submissionFingerprint: { type: String, index: true },
  // Set when the requester confirmed creating an order identical to a recent one.
  duplicateOverride: {
    confirmed: { type: Boolean, default: false },
    by:        { type: Schema.Types.ObjectId, ref: 'user' },
    at:        { type: Date },
    similarTo: { type: Schema.Types.ObjectId },
  },
}, { timestamps: true });

PurchaseOrderSchema.plugin(timestamps);

PurchaseOrderSchema.statics.countOrders = async function () {
  return await this.countDocuments();
};
PurchaseOrderSchema.pre('save', async function(next) {
  // If email is not already set
  if (!this.email) {
    try {
      // Assuming you have imported your User model
      const user = await User.findById(this._id);
      if (user) {
        this.email = user.email;
      }
    } catch (error) {
      return next(error);
    }
  }
  next();
});
PurchaseOrderSchema.set('toJSON',{
  transform:function(doc,ret){
    delete ret.Approvals;
    return ret
  }
})


module.exports = model("PurchaseOrder", PurchaseOrderSchema);