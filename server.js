
// Core modules
const path = require("path");
const csrf=require("csurf")
// Third-party packages
const express = require("express");
const cors = require("cors");
const cookieParser = require("cookie-parser");
const helmet=require("helmet")
require("./Global_Functions/checkExpiry");
require("./Global_Functions/checkSkipRentalExpiry");
require("./Global_Functions/taskReminders");
const { runLeaveWorkStatus } = require("./Global_Functions/leaveWorkStatus");
const { runExchangeRateCheck } = require("./Global_Functions/exchangeRates");
// Custom modules
const connectDB = require("./db");
const { runStartupSeeds } = require("./services/startupSeeds.service");
const cspmiddleware=require("./middlewares/csp")
const auth=require("./middlewares/check-auth")
const redis = require("redis");
const {mountMcp}=require("./halden_mcp/http")
// Route imports
const UserSchema=require('./models/users_')
const uploadRoutes = require("./routes/v1/fileupload");
const skiptrackRoutes=require("./routes/v1/skips_route")
const truckRoutes=require("./routes/v1/truck.routes")
const driverRoutes=require("./routes/v1/driver.routes")
const skipRelationalRoutes=require("./routes/v1/skips.routes")
const waybillRoutes=require("./routes/v1/waybill.routes")
const siteApproverRoutes=require("./routes/v1/siteApprover.routes")
const manifestRoutes=require("./routes/v1/manifest.routes")
const projectRoutes=require("./routes/v1/project.routes")
const departmentRoutes = require("./routes/v1/Department_route");
const companyDataRoutes = require("./routes/v1/CompanyDataRoute");
const supplierRoutes = require("./routes/v1/suppliers");
const productRoutes = require("./routes/v1/products");
const orderRoutes = require("./routes/v1/orders");
const orderV2Routes = require("./routes/v2/order.routes");
const userRoutes = require("./routes/v1/users");
const signinRoutes = require("./routes/v1/signin");
const adminUserRoutes = require("./routes/v1/admin_user");
const accessRoutes = require("./routes/v1/access");
const adminTestRoutes = require("./routes/v1/admin_test");
const taskRoutes = require("./routes/v1/task");
const assetsRoutes = require("./routes/v1/assets_route");
const InventoryRoute=require("./routes/v1/Inventoy_route")
const activityroute=require("./routes/v1/activityroute")
const testDBRoute = require("./routes/v1/test-db");
const inventorylogs=require("./routes/v1/inventorylogs_route")
const roles_departments=require("./routes/v1/roles&departments")
const monitoring=require("./routes/v1/Monitoring_route")
const Scheduling=require("./routes/v1/SchedulingRoutes")
const Otp=require("./routes/v1/OTP_route")
const PaymentDetails=require("./routes/v1/PaymentRoute")
const FileTrack=require("./routes/v2/FileTracking")
const ComplianceLog=require("./routes/v2/ComplianceLog")
const leaveRoutes=require("./routes/v2/leave.routes")
const approvalSettingsRoutes=require("./routes/v2/approvalSettings.routes")
const usageRoutes=require("./routes/v2/usage.routes")
const taskV2Routes=require("./routes/v2/task.routes")
const kpiRoutes=require("./routes/v2/kpi.routes")
const TenderRoutes = require("./routes/v1/tender")
const aiRoutes = require("./ai/ai.routes")
const swaggerUi = require("swagger-ui-express");
const swaggerSpec = require("./docs/swagger");
const  createFeedbackRoutes  = require('./routes/v2/feedback.routes');
const { FeedbackController } = require('./controllers/FeedbackController');
const { FeedbackService } = require('./services/FeedbackService');
const FeedbackRepository  = require('./repositories/FeedbackRepository');
const { FeedbackValidator } = require('./services/validation/FeedbackValidator');
const { EmailNotificationService } = require('./services/NotificationService');
const { errorHandler, notFound } = require('./middlewares/errorHandler');
const { check } = require("./controllers/compliance.controller");
const { handleCspReport } = require("./controllers/cspReport.controller");
// Initialize Express
const app = express();

// CORS must be first — before helmet and any other middleware
// so that preflight OPTIONS requests get the correct headers.
// See config/cors.js — custom headers (incl. Idempotency-Key) must stay allowed.
const corsOptions = require("./config/cors");
app.use(cors(corsOptions));


// Middleware
app.use(express.json({
  type: ["application/json", "application/csp-report", "application/reports+json"],
}));
app.use(express.urlencoded({ extended: true }));
app.use(cookieParser());
app.use(helmet({
  crossOriginResourcePolicy: { policy: "cross-origin" },
}));
const csrfProtection=csrf({cookie:true})
app.use(testDBRoute);
app.use(cspmiddleware)
mountMcp(app)

// Static file serving
app.use("/uploads", express.static(path.join("uploads")));

// Connect to database, then insert any missing reference data and bring
// leave statuses up to date (On-Leave / back On-Site) for days the server was down.
// A connection failure still rejects exactly as before; seeds never throw.
connectDB()
  .then(runStartupSeeds)
  .then(() => runLeaveWorkStatus().catch((e) => console.error("[leave-status] startup sync failed:", e.message)))
  .then(() => runExchangeRateCheck().catch((e) => console.error("[exchange-rates] startup check failed:", e.message)));

// Route usage
app.use("/api/supplier", supplierRoutes);
app.use("/api/products", productRoutes);
app.use("/api/orders", orderRoutes);
app.use("/api/v2/orders", orderV2Routes);
app.use("/api/users", userRoutes);
app.use("/api/signin", signinRoutes);
app.use("/api/fileupload", uploadRoutes);
app.use("/api/admin-user", adminUserRoutes);
app.use("/api/access", accessRoutes);
app.use("/api/admin_test", adminTestRoutes);
app.use("/api/department", departmentRoutes);
app.use("/api/tasks", taskRoutes);
app.use("/api/assets", assetsRoutes);
app.use("/api/companydata", companyDataRoutes);
app.use("/api/inventory", InventoryRoute);
app.use("/api/inventory/activities", activityroute);
app.use("/api/skiptrack", skiptrackRoutes);
app.use("/api/trucks", truckRoutes);
app.use("/api/drivers", driverRoutes);
app.use("/api/skips", skipRelationalRoutes);
app.use("/api/waybills", waybillRoutes);
app.use("/api/site-approvers", siteApproverRoutes);
app.use("/api/manifests", manifestRoutes);
app.use("/api/projects", projectRoutes);
app.use("/api/inventorylogs",inventorylogs)
app.use("/api/roles&departments",roles_departments)
app.use("/api/monitoring",monitoring)
app.use("/api/scheduling",Scheduling)
app.use("/api/otp",Otp)
app.use("/api/paymentdetails",PaymentDetails)
app.use("/api/v2/filetrack",FileTrack)
app.use("/api/v2/compliance",ComplianceLog)
app.use("/api/v2/leave",leaveRoutes)
app.use("/api/v2/approval-settings",approvalSettingsRoutes)
app.use("/api/v2/usage",usageRoutes)
app.use("/api/v2/tasks",taskV2Routes)
app.use("/api/v2/performance",kpiRoutes)
app.use("/api/tenders", TenderRoutes)
app.use("/api/ai", aiRoutes)


console.log('Creating repository...');
const feedbackRepository = new FeedbackRepository();

console.log('Creating validator...');
const feedbackValidator = new FeedbackValidator();

console.log('Creating notification service...');
const notificationService = new EmailNotificationService();

console.log('Creating service...');
const feedbackService = new FeedbackService(
  feedbackRepository,
  feedbackValidator,
  notificationService
);

console.log('Creating controller...');
const feedbackController = new FeedbackController(feedbackService);

// Verify controller methods
console.log('Controller methods:', Object.getOwnPropertyNames(Object.getPrototypeOf(feedbackController)));
console.log('createFeedback exists:', typeof feedbackController.createFeedback === 'function');
console.log('getAllFeedback exists:', typeof feedbackController.getAllFeedback === 'function');


// Routes
console.log('Setting up routes...');
const feedbackRoutes = createFeedbackRoutes(feedbackController);
app.use('/api/feedback', feedbackRoutes);
app.use("/api/docs", swaggerUi.serve, swaggerUi.setup(swaggerSpec))
app.get("/api/docs.json", (req, res) => res.json(swaggerSpec));
app.use(errorHandler);

app.use((req, res, next) => {
  const csrfExcludedPaths = [
    "/api/admin-user/login",
    "/api/fileupload",
    "/api/companydata",
    "/api/orders/memo",
    "/api/disbursement-schedules/:id/submit",
    "/api/scheduling/disbursement-schedules/:id",
    "/api/otp/",
    "/api/site-approvers/login",
    "/api/site-approvers/verify-otp",
    "/api/site-approvers/forgot-password",
    "/api/site-approvers/reset-password",
    "/api/site-approvers/request-otp",
    "/api/site-approvers/change-password",
    "/api/manifests/:id/sign",
    "/api/manifests/:id/reject",
    "/api/v2/filetrack",
    "/api/save-token",
    "/api/savetoken",
    "/save-token",
    "/api/tenders/upload",
    "/csp-report",
    "/csp-report/",
    "/save-token",
  ];

  const isExcludedPath = csrfExcludedPaths.some((pathPattern) => {
    if (!pathPattern.includes(":")) {
      return req.path === pathPattern;
    }

    // Support route patterns with params (e.g. /api/items/:id)
    const regexPattern = `^${pathPattern.replace(/:[^/]+/g, "[^/]+")}$`;
    return new RegExp(regexPattern).test(req.path);
  });
  
  const isUnsafeMethod = ["POST", "PUT", "PATCH", "DELETE"].includes(req.method);
  
  
  // csurf reports a bad token through next(err), not by throwing: errorHandler (mounted last) turns it into a 403
  if (isUnsafeMethod && !isExcludedPath) {
    return csrfProtection(req, res, next);
  }
  next();
})

const redisClient = redis.createClient({
  socket: {
    reconnectStrategy: (retries) => Math.min(retries * 100, 3000),
    keepAlive: 5000,
  },
});
redisClient.on("error", (err) => console.error("Redis client error:", err.message));
redisClient.connect().catch(console.error);
app.get("/api/csrf-token", csrfProtection, async (req, res) => {
  const sessionId = req.cookies.sessionId;
  const checkSessionId = await redisClient.get(`session:${sessionId}`);
  if (!checkSessionId) {
    return res.status(401).json({ message: "Unauthorized" });
  }
  res.cookie("XSRF-TOKEN", req.csrfToken());

  return res.status(200).json({ message: "CSRF token set" });
});
// Health check route
app.get("/", (req, res) => {
  try {
    console.log("✅ Server is running and ready to accept requests!");
    res.status(200).send("Welcome to the Procurement API!");
  } catch (err) {
    console.error("❌ Server error:", err);
    res.status(500).send("Server error");
  }
});

// Notification-token
const saveNotificationTokenHandler = async (req, res) => {
  try{

    const { currentToken } = req.body;
    console.log("Received token:", currentToken);
    
    const {userId}=req.user
    if (!currentToken) {
      return res.status(400).json({ error: "Token is required" });
    }
    const currentUser=await UserSchema.findById({_id:userId})
    if(!currentUser){
      return res.status(404).json({message:"there is no such user"})
    }
    currentUser.NotificationToken=currentToken
    
    await currentUser.save()
    console.log("token saved")
    
    res.status(200).json({ message: "Token saved successfully" });
  }catch(error){
    console.error("notification error",error)

  }
};

app.post('/api/save-token', auth, saveNotificationTokenHandler);


app.post('/csp-report', handleCspReport)

// Nothing matched: JSON 404. Then errors from everything above (including the CSRF check) as JSON.
app.use(notFound);
app.use(errorHandler);

// Start server
const PORT = process.env.PORT || 3001;
app.listen(PORT, "0.0.0.0", () =>
  console.log(`🚀 Server running on port ${PORT}`)
);


module.exports=app
