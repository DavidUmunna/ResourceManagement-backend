const {Schema, model}=require('mongoose')
const { LEAVE_CATEGORIES } = require('../constants/leave.constants')
const { USER_LEVELS } = require('../constants/userLevel.constants')


const UserSchema = new Schema({
  name: { type: String, required: true },
  // Staff without an app login (no email, never sign in) are kept as users with hasLogin: false
  // so leave, balances and departments work the same for them. Admins act on their behalf.
  hasLogin: { type: Boolean, default: true },
  // Unique when set (see the index below); only required for people who sign in.
  email: { type: String, trim: true, required: function () { return this.hasLogin !== false } },
  // Never returned by queries unless asked for with .select('+password') (login only)
  password: { type: String, select: false, required: function () { return this.hasLogin !== false } },
  Department:{type:String, enum:["waste_management_dep","PVT","Environmental_lab_dep","accounts_dep","Human resources","Administration",
    "IT","QHSE_dep","Procurement_department","Contracts_Department","Business_Development","Engineering_Department","Visitor"]},
  role: { type: String, enum: ["admin", "procurement_officer","human_resources","staff",
    "internal_auditor","Financial_manager","global_admin","Waste Management Manager","Waste Management Supervisor","Logistics Manager",
    "PVT_manager","lab_supervisor","Environmental_lab_manager","Accountant","Director","QHSE Coordinator","Documentation_officer",
    "Contracts_manager","BD_manager","Engineering_manager","Visitor","Facility Manager"], default: "staff" },
  canApprove: {
      type: Boolean,
      default: false
    },
  WorkStatus:{type:String,enum:["On-Site","On-Leave","Remote"],default:"On-Site"},
  // Who last changed WorkStatus: "leave" (the approved-leave sync) or "admin" (the users panel).
  // The sync only undoes statuses it set itself, so an admin's manual On-Leave sticks.
  WorkStatusSetBy:{type:String,enum:["leave","admin"],default:null},
  // Staff grade for leave (MANAGER | ASSISTANT_MANAGER | SENIOR | JUNIOR). Decides annual leave.
  // Unset until HR assigns it; annual leave can't be requested without it.
  leaveCategory:{type:String,enum:[...LEAVE_CATEGORIES,null],default:null},
  // Level in the organisation (SENIOR_MANAGER | MANAGER | ASSISTANT_MANAGER | SENIOR_STAFF |
  // JUNIOR_STAFF). Set by hand from the Users panel; null until someone sets it.
  level:{type:String,enum:[...USER_LEVELS,null],default:null},
  // Shown on the leave application form (LF 01); set by HR/admin
  // Staff number, e.g. EMP-00042. Set by the system (services/employeeId.service.js); HR can change it
  employeeId:{type:String,trim:true,default:''},
  joiningDate:{type:Date,default:null},
  position:{type:String,trim:true,default:''},
  NotificationToken:{type:String},
  // Hidden from queries: a leaked reset token lets anyone set this user's password
  resetToken:{ type: String, select: false },
  resetTokenExpiration:{ type: Date, select: false }
  
}, { timestamps: true, toJSON: { virtuals: true }, toObject: { virtuals: true } });

// Virtual reverse-reference: populate a user's leave balances across years
// Usage: User.findById(id).populate('leaveBalances')
UserSchema.virtual('leaveBalances', {
  ref: 'LeaveBalance',
  localField: '_id',
  foreignField: 'user',
});


// Emails are unique, but several staff without a login can have none. Replaces the old plain
// unique index on existing databases via a one-time startup job (services/startupSeeds.service.js).
UserSchema.index({ email: 1 }, { unique: true, partialFilterExpression: { email: { $type: 'string' } } })

// No two people share an employee ID. Users without one yet ('') are left out.
UserSchema.index({ employeeId: 1 }, { unique: true, partialFilterExpression: { employeeId: { $type: 'string', $gt: '' } } })

// Every new account gets the next employee ID unless one was given
UserSchema.pre('save', async function assignEmployeeId() {
  if (!this.isNew || this.employeeId) return;
  const { nextEmployeeId } = require('../services/employeeId.service');
  this.employeeId = await nextEmployeeId();
});

module.exports=model("user", UserSchema);
