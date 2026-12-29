const {Router}=require('express')
const User=require('../../models/users_');
const users_ = require('../../models/users_');
require('dotenv').config({ path: './.env' });
const bcrypt=require("bcrypt")
const auth=require("../../middlewares/check-auth")
const crypto=require("crypto")
const {transporter} = require('../../emailnotification/emailNotification');
const csrf=require("csurf")
const csrfProtection=csrf({cookie:true})
const { DEPARTMENT_ADMIN_ROLES, USER_ADMIN_ROLES } = require("../../constants/department.constants")
const { USER_LEVELS } = require("../../constants/userLevel.constants")
const { LEAVE_CATEGORIES } = require("../../constants/leave.constants")
const Department = require("../../models/Department")
const { isHeadOfAnyDepartment } = require("../../services/departmentAccess")
const membership = require("../../services/departmentMembership")
const { removeApproverFromOpenOrders } = require("../../services/approverRouting.service")
const router=Router()

// Roles that may see full user details (email, role, department, status) in the users list:
// Users page (global_admin), Leave Admin (admin/global_admin/HR), Leave Summary (Director),
// and the department page (DEPARTMENT_ADMIN_ROLES).
const USER_LIST_FULL_ROLES = [...new Set([...DEPARTMENT_ADMIN_ROLES, "Director"])]

// Creating, editing and deleting accounts (and looking one up by email) is for user admins only.
const requireUserAdmin = (req, res, next) => {
  if (!USER_ADMIN_ROLES.includes(req.user?.role)) {
    return res.status(403).json({ success: false, message: "Only global admins can manage user accounts" })
  }
  next()
}

router.get("/", auth, async (req, res) => {
  try {
    const fullAccess = USER_LIST_FULL_ROLES.includes(req.user?.role)
    // Heads of department only need names and ids (the department page's "Add member" list)
    const namesOnly = !fullAccess && await isHeadOfAnyDepartment(req.user?.userId)
    if (!fullAccess && !namesOnly) {
      return res.status(403).json({ message: "You do not have access to the users list" })
    }

    const page       = Math.max(1, parseInt(req.query.page)  || 1);
    const limit      = Math.min(100, Math.max(1, parseInt(req.query.limit) || 20));
    const skip       = (page - 1) * limit;
    const search     = req.query.search     ? req.query.search.trim()     : '';
    const department = req.query.department ? req.query.department.trim() : '';
    const role       = req.query.role       ? req.query.role.trim()       : '';

    const filter = {};
    if (department) filter.Department = department;
    if (role)       filter.role       = role;
    if (search) {
      const regex = new RegExp(search, 'i');
      filter.$or  = [{ name: regex }, { email: regex }];
    }

    const [users, total] = await Promise.all([
      User.find(filter).select(namesOnly ? "name" : "-resetToken -resetTokenExpiration -NotificationToken")
        .sort({ name: 1 }).skip(skip).limit(limit).lean(),
      User.countDocuments(filter),
    ]);

    const data = users.map(u => { delete u.password; return u; });

    res.status(200).json({
      data,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "Server error" });
  }
});
/*router.get("/:email", async (req, res) => {
  try {
    const { email } = req.params;
    console.log(email);

    const user = await User.findOne({ email });

    if (user) {
      res.status(200).json({ success: true, message: "user exists" });
    } else {
      res.status(404).json({ success: false, message: "user does not exist" });
    }
  } catch (error) {
    res.status(500).json({ message: "An error occurred while getting user" });
  }
});*/


router.get("/:email", auth, requireUserAdmin, async (req, res) => {
  try {
    const { email } = req.params;
    
    if (!email) {
      return res.status(400).json({ error: "Email is required" });
    }

    // Fetch user orders
    const userRequests = await users_.find({ email });

    if (!userRequests.length) {
      return res.status(404).json({ message: "No user found for this email" });
    }

    res.status(200).json(userRequests);
  } catch (error) {
    console.error("Error fetching user :", error);
    res.status(500).json({ error: "Failed to retrieve user" });
  }
});

router.get("/roles&departments",async(req,res)=>{
  try{
    const general_access= ["procurement_officer", "human_resources", "internal_auditor", "global_admin","admin",
      "Financial_manager","Accountant","Director",];

    const departmental_access=["waste_management_manager","waste_management_supervisor","PVT_manager","Environmental_lab_manager","PVT_manager","lab_supervisor"]

    const approved_access=["accounts_dep"]

    res.status(200).json({message:"response successful",general_access,departmental_access,approved_access})
  }catch(error){
    console.error("from roles&departments:",error)
    res.status(500).json({message:"server error"})
  }
})
//create the user
router.post('/', auth, requireUserAdmin, async (req, res) => {
  try {
    const can_approve_roles = ["procurement_officer", "human_resources", "internal_auditor", "global_admin","waste_mnagement_manager","waste_management_supervisor",
      "PVT_manager","Environmental_lab_manager","Financial_manager","Accountant","Director","Contracts_manager"];
    const { name, email, password, Department, role, hasLogin, leaveCategory, employeeId } = req.body;

    // Staff without an app login: no email or password, never sign in; admins/HR file their leave.
    if (hasLogin === false || hasLogin === 'false') {
      if (typeof name !== 'string' || !name.trim()) {
        return res.status(400).json({ message: "Name is required" })
      }
      if (leaveCategory && !LEAVE_CATEGORIES.includes(leaveCategory)) {
        return res.status(400).json({ message: `Leave category must be one of: ${LEAVE_CATEGORIES.join(', ')}` })
      }
      // Left blank, the system assigns the next one (EMP-00001, ...)
      const givenId = typeof employeeId === 'string' ? employeeId.trim() : '';
      if (givenId && await User.exists({ employeeId: givenId })) {
        return res.status(409).json({ message: "That employee ID is already used by someone else" })
      }
      const staffMember = new User({
        name: name.trim(),
        Department,
        role: role || 'staff',
        hasLogin: false,
        canApprove: false,
        leaveCategory: leaveCategory || null,
        employeeId: givenId,
      });
      await staffMember.save();
      if (Department) await membership.onUserDepartmentSet(staffMember, null, Department);
      return res.status(201).json({ success: true, message: "Staff member added (no app login)", data: staffMember });
    }

    if (!/^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-z]{2,}$/.test(email)){
      return res.status(403).json({message:"email does not match format"})
    }
    if (!name || typeof password !== 'string' || password.length < 8) {
      return res.status(400).json({message:"Name and a password of at least 8 characters are required"})
    }
    if (await User.exists({ email })) {
      return res.status(400).json({message:"A user with this email already exists"})
    }
    const hashedPassword = await bcrypt.hash(password, 10);

    const new_user = new User({
      name,
      email,
      password: hashedPassword, //assign the hashed password
      Department,
      role,
      canApprove: can_approve_roles.includes(role) // assign this directly
    });

    await new_user.save();
    if (Department) await membership.onUserDepartmentSet(new_user, null, Department);
    res.status(201).json({success:true,message:"User creation was successful"});

  } catch (error) {
    console.error(error);
    res.status(400).json({success:false, message: "Error: User not created", error: error.message });
  }
});


router.put("/reset" ,async (req, res) => {
  try {
      const { email } = req.body;
      console.log(email) // Get email from URL params
      const user = await User.findOne({ email });

      if (user) {
        const token=crypto.randomBytes(32).toString('hex')
        user.resetToken=token;
        user.resetTokenExpiration=new Date(Date.now()+(1000*60*15))
;       console.log("resettoken:",user.resetTokenExpiration)
        await user.save()
        const FRONTEND_URL=process.env.FRONTEND_BASED_URL
        const resetLink = `${FRONTEND_URL}/reset-password?token=${token}`;
        const mailOptions = {
          from: '"Halden Resource management"<noreply@Haldengroup.ng>',
          to: user.email,
          subject: 'Password Reset Request',
          html: `
          <p>You requested a password reset.</p>
          <p>Click this link to reset your password: <a href="${resetLink}">${resetLink}</a></p>
          <p>This link will expire in 15 minutes.</p>
          `,
        };
        await  transporter.sendMail(mailOptions);
        // Never return the user here: it carried the new resetToken, which let anyone reset any password
        return res.status(200).json({success:true, message:  "If this email exists, a reset link will be sent." });
      } else {
          // Same answer either way, so this can't be used to check which emails have accounts
          return res.status(200).json({success:true, message:  "If this email exists, a reset link will be sent." });
      }
  } catch (error) {
      console.error("Error fetching user:", error);
      return res.status(500).json({ message: "Internal server error" });
  }
});

router.put("/reset-password", async (req, res) => {
  const { token, newPassword } = req.body;
  if (!token || !newPassword) {
    return res.status(400).json({ message: "New password is required" });
  }

  try {
    const user = await User.findOne({ resetToken: token,
    resetTokenExpiration: { $gt: Date.now() }});

    if (!user) {
      return res.status(404).json({success:false, message: "invalid or expired token " });
    }

    // ✅ Hash the new password
    user.password = await bcrypt.hash(newPassword, 12);
    user.resetToken = undefined;
    user.resetTokenExpiration = undefined;
    await user.save();

    res.status(200).json({success:true, message: "Password updated successfully" });
  } catch (error) {
    console.error("from update password:",error)
    res.status(500).json({ message: "Server error", error: error.message });
  }
});

router.put("/:id/updateuser", auth, requireUserAdmin, async(req,res)=>{
  try{
    const {Department,canApprove,name,email,password,role,WorkStatus,level}=req.body
    const {id}=req.params
    // level: one of USER_LEVELS, or null / '' to clear it. Left alone when not sent.
    if (level !== undefined && level !== null && level !== '' && !USER_LEVELS.includes(level)) {
      return res.status(400).json({ success:false, message:`Level must be one of: ${USER_LEVELS.join(', ')}` })
    }
    const user_update=await User.findById(id)
    if (!user_update) {
      return res.status(404).json({ message: "User not found" });
    }
    const previousDepartment = user_update.Department
    const previousName = user_update.name
    const previousCanApprove = user_update.canApprove
        
    if (Department){
      user_update.Department=Department
    }
    if (email){
      user_update.email=email

    }
    // Giving a staff member without a login an account: both an email and a password are needed.
    const givingLogin = user_update.hasLogin === false && email &&
      typeof password === 'string' && password.trim() !== ''
    if (givingLogin) {
      if (password.length < 8) {
        return res.status(400).json({ success:false, message:"A password of at least 8 characters is required" })
      }
      user_update.hasLogin = true
    }
    // Sent as a boolean (or "true"/"false"); false must be saved too, to remove approval rights.
    if (canApprove !== undefined && canApprove !== null && canApprove !== ''){
      user_update.canApprove = canApprove === true || canApprove === 'true'
    }
    // Someone without a login could never act on an approval
    if (user_update.hasLogin === false) user_update.canApprove = false
    if (name){
      user_update.name=name
    }
    // Only an actual change counts as the admin setting it: the panel resends the whole form.
    if(WorkStatus && WorkStatus !== user_update.WorkStatus){
      user_update.WorkStatus=WorkStatus
      user_update.WorkStatusSetBy='admin'
    }
    if(role){
      user_update.role=role
    }
    if (level !== undefined) {
      user_update.level = level || null
    }
    if (typeof password === 'string' && password.trim() !== '') {
      const hashedPassword = await bcrypt.hash(password, 10);
      user_update.password = hashedPassword; // was User.password, which never saved the new password
    }

    await user_update.save()
    // Keep department member lists in step with users.Department and the user's name
    if (Department && Department !== previousDepartment) {
      await membership.onUserDepartmentSet(user_update, previousDepartment, Department)
    }
    if (name && name !== previousName) {
      await membership.onUserRenamed(user_update._id, name)
    }
    // Approval rights removed: they can no longer approve, so take them off open orders
    // (reassigning any order they were the last approver of).
    let approvals
    if (previousCanApprove && !user_update.canApprove) {
      approvals = await removeApproverFromOpenOrders(user_update._id)
      if (approvals.failed.length) {
        console.error(`[po-approvals] could not reassign ${approvals.failed.length} order(s) from ${user_update._id}:`, JSON.stringify(approvals.failed))
      }
    }
    const { password: _omit, ...safeUser } = user_update.toObject()
    res.status(200).json({success:true,message:"user details updated successfully",data:safeUser,...(approvals && { approvals })})

  }catch(error){
    console.error("this error originated from users PUT:",error)
    res.status(500).json({success:false,message:"server error"})
  }
})
//delete User
router.delete('/:id', auth, requireUserAdmin, csrfProtection, async (req,res)=>{
  try{
      const { id } = req.params
      if (String(id) === String(req.user?.userId)) {
        return res.status(400).json({ message: "You cannot delete your own account" })
      }
      const headOf = await Department.findOne({ "headOfDepartment.user": id }).select("name").lean()
      if (headOf) {
        return res.status(400).json({ message: `This user is head of ${headOf.name}. Assign a new head before deleting them.` })
      }
      const deleteuser=await User.findByIdAndDelete(id)
      if (!deleteuser){
        return res.status(404).json({ message: "User not found" });
      }
      // Remove them from every department member list
      await Department.updateMany({ "users._id": deleteuser._id }, { $pull: { users: { _id: deleteuser._id } } })
      res.json({ message: "User deleted successfully" });
  }catch(err){
    console.error("Error deleting user:", err)
    res.status(500).json({ message: "Error deleting User" });
  }
})

module.exports=router;