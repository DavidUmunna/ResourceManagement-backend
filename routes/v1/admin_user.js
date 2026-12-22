const { Router } = require('express');
const bcrypt = require('bcrypt');
const AdminUser = require('../../models/users_');
const admin_middle=require('./admin_test')
const {v4:uuidv4}=require("uuid")
const { rateLimit } = require('express-rate-limit');
const redis = require('redis');
const leaveRepository = require('../../repositories/leave.repository');
const { recordSignIn } = require('../../services/usageTracking.service');
const redisClient = redis.createClient({
  socket: {
    host: "127.0.0.1", // or "localhost"
    port: 6379
  }
});

redisClient.connect().catch(console.error); 
var loginRateLimiter = rateLimit({
  windowMs: 30 * 60 * 1000, // 30 minutes
  limit: 100, 
  keyGenerator: (req) => {
    // use the email or username from request body
    return req.body.username || req.ip;
  },
});
const router = Router();



// Login route

router.post('/login', loginRateLimiter, async (req, res) => {
  try {
    const { username, password } = req.body;
    if (!/^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-z]{2,}$/.test(username)){
      return res.status(400).json({message:"the username entered is Not Valid"})
      
    }
    // password is select:false on the model, so ask for it explicitly here
    const user_data = await AdminUser.findOne({ email: username }, '+password').lean();

    // Staff without an app login have no password and can never sign in
    if (!user_data || user_data.hasLogin === false || !user_data.password ||
        typeof password !== 'string' || !(await bcrypt.compare(password, user_data.password))) {
      return res.status(401).json({ message: "Invalid email or password" });
    }

    const sessionId = uuidv4(); // create a unique session ID

    await redisClient.set(
      `session:${sessionId}`,
      JSON.stringify({
        userId: user_data._id,
        role: user_data.role,
        email: user_data.email,
        name: user_data.name,
        WorkStatus: user_data.WorkStatus,
        canApprove: user_data.canApprove,
        Department: user_data.Department,
        employeeId: user_data.employeeId || '',
        createdAt:user_data.createdAt
      }),
      'EX',
      1200 // 15 minutes TTL
    );
    // The session ID is not logged: it works like a password while the session lasts.
    // For the App Usage page; never throws, so a tracking problem can't block a sign-in.
    await recordSignIn(user_data._id);
    res.cookie("sessionId", sessionId, {
      httpOnly: true,
      maxAge: 20 * 60 * 1000, // 15 minutes
      sameSite: process.env.NODE_ENV === "production" ? "None" : "Lax",
      secure: process.env.NODE_ENV === "production"
    });

    const currentYear = new Date().getFullYear();
    const leaveBalance = await leaveRepository.getOrCreateBalance(user_data._id, currentYear);

    res.json({ success: true,
       message: "Login successful",
       user:{
        userId: user_data._id,
        role: user_data.role,
        email: user_data.email,
        name: user_data.name,
        WorkStatus: user_data.WorkStatus,
        canApprove: user_data.canApprove,
        Department: user_data.Department,
        employeeId: user_data.employeeId || '',
        createdAt:user_data.createdAt,
        leaveBalance: leaveBalance.toObject({ virtuals: true })
       } });

  } catch (err) {
    console.error("Login error:", err);
    return res.status(500).json({ message: "Server error" });
  }
});


router.post('/logout', async (req, res) => {
  try {
    const sessionId = req.cookies && req.cookies.sessionId;

    if (!sessionId) {
      return res.status(400).json({
        success: false,
        message: "No active session found",
      });
    }

    // Delete the Redis session created during login.
    const deletedSessions = await redisClient.del(`session:${sessionId}`);

    // Clear the sessionId cookie
    res.clearCookie("sessionId", {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: process.env.NODE_ENV === "production" ? "None" : "Lax",
    });

    if (!deletedSessions) {
      return res.status(200).json({
        success: true,
        message: "Session already expired and cookie cleared",
      });
    }

    console.log("User logged out. Session cleared:", sessionId);

    return res.status(200).json({
      success: true,
      message: "Logged out and session cleared",
    });

  } catch (error) {
    console.error("Logout error:", error);
    return res.status(500).json({
      success: false,
      message: "Server error detected",
    });
  }
});



module.exports = router;