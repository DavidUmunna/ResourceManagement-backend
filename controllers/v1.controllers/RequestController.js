const users=require("../../models/users_")
const PurchaseOrder = require("../../models/PurchaseOrder")
const { computeApprovers } = require("../../services/approverRouting.service")
const { CURRENCY_CODES, isValidCurrency } = require("../../constants/currency.constants")
const { nairaRateFor } = require("../../services/exchangeRate.service")
const {  StaffResponseAlert,MoreInformationAlert } = require("./notification")
//const requests=require("../models/PurchaseOrder")
const {getPagination,getPagingData}=require("../../Global_Functions/pagination")
const ReviewedRequests = async (req, res) => {
  try {
    const { orderId } = req.query
    //console.log("orderId:", req.query);

    if(!orderId){
      return res.status(400).json({success:false, message:"missing OrderId"})
    }

    const request = await PurchaseOrder.findById(orderId);

    if (!request) {
      return res.status(404).json({ success: false, message: "Order not found" });
    }

    const Approvals = request.Approvals?.filter(
      (admin) => admin.status === "More Information"
    ) || [];
    const Approval_names=Approvals.map(a=>(a.admin))

    res.status(200).json({ success: true, data: Approval_names });

  } catch (error) {
    console.error("Error in operation", error);
    res.status(500).json({ success: false, message: "Error in processing" });
  }
};
const GetOverallMonthlyRequests = async (req, res) => {
    try {
        const {Department}=req.query
        const query={}
        const now = new Date();
        const startOfDay = new Date(Date.UTC(
            now.getUTCFullYear(),
            now.getUTCMonth(),
        
            1, 0, 0, 0
        ));
     
        
        const endOfDay = new Date(Date.UTC(
            now.getUTCFullYear(),
            now.getUTCMonth()+1,
            0,23, 59, 59, 999
        ));
       
        query.createdAt = {
            $gte: startOfDay,
            $lte: endOfDay,
        };
        const Requests = await PurchaseOrder.find(query).populate("staff", "name email Department").lean() // password is hidden by the model (select: false); "-password" here would mix inclusion and exclusion and throw

        
        const filteredRequests=Requests.filter((request)=>{
            
            plainRequest=JSON.stringify(request, null, 2)
            if(Department){
                return request.staff?.Department===Department
            }
            return true
        }
        
        )
       
        
        const totalDailyRequests=filteredRequests.length
 

        res.status(200).json({
            message: "Total requests for the month",
            total: filteredRequests.length,
            data: Department? filteredRequests:Requests
        });
    } catch (error) {
        console.error("An error occurred", error);
        res.status(500).json({ message: "Server Error" });
    }
};

const MonthlyStaffRequest=async(req,res)=>{
    try{
        const {userId, statuses}=req.query

        const query={}
        if (userId){
            query.staff=userId
        }

        if (statuses) {
            // Explicit status filter (e.g. the follow-up picker needs the user's
            // Pending/Approved requests): return ALL matching requests regardless
            // of age — the current-month window below would hide older ones.
            const list = String(statuses).split(",").map((s) => s.trim()).filter(Boolean);
            if (list.length) query.status = { $in: list };
        } else {
            // Default (dashboard monthly stats): limit to the current-month window.
            // First day of this month 00:00 to last day of this month 23:59:59.999 (UTC).
            // The old window ran from the last day of the previous month to about the
            // 25th, so requests made late in the month were missing from staff counts.
            const now = new Date();
            const startOfDay = new Date(Date.UTC(
                now.getUTCFullYear(),
                now.getUTCMonth(),
                1, 0, 0, 0, 0
            ));

            const endOfDay = new Date(Date.UTC(
                now.getUTCFullYear(),
                now.getUTCMonth() + 1,
                0, 23, 59, 59, 999
            ));

            query.createdAt = {
                $gte: startOfDay,
                $lte: endOfDay,
            };
        }
        const Requests = await PurchaseOrder.find(query)

     

        res.status(200).json({
            message: "Total requests for today",
            data: Requests,
        });


    }catch(error){
        console.error("An error occurred staff Requests", error);
        res.status(500).json({ message: "Server Error" });
 
    }
}

const UpdateExistingRequest = async (req, res) => {
  try {
    const { id } = req.params;
    const {userId}=req.user
    const { Title, supplier, remarks, products, currency } = req.body;

    if (currency && !isValidCurrency(currency)) {
      return res.status(400).json({ success: false, message: `currency must be one of ${CURRENCY_CODES.join(", ")}` });
    }

    const updateform = {};
    if (Title) updateform.Title = Title;
    if (supplier) updateform.supplier = supplier;
    if (remarks) updateform.remarks = remarks;
    if (products) updateform.products = products;
    if (currency) {
      // A corrected currency takes the rate as at the day the order was made;
      // an unchanged currency keeps the rate the order already has.
      const existing = await PurchaseOrder.findById(id).select("currency createdAt").lean();
      if (!existing) return res.status(404).json({ success: false, message: "Request not found" });
      if ((existing.currency || "NGN") !== currency) {
        updateform.currency = currency;
        updateform.nairaRate = await nairaRateFor(currency, existing.createdAt);
      }
    }
    if (userId) updateform.EditedBy=userId;
    const updatedRequest = await PurchaseOrder.findByIdAndUpdate(
      id,
      updateform,
      { new: true })
      .populate("staff", "-password -__v  -canApprove -_id")
      .populate("PendingApprovals")
      .populate("EditedBy");

    if (!updatedRequest) {
      return res.status(404).json({ success: false, message: "Request not found" });
    }

    return res.status(200).json({ success: true, data: updatedRequest });
  } catch (error) {
    return res.status(500).json({ success: false, message: "Server Error" });
  }
};


  

const MoreInformation=async(req,res)=>{
    const {id:orderId}=req.params
    const {adminName,comment}=req.body
    const user=req.user
    if (!user.canApprove){
        return res.status(403).json({message:'you are not authorized to approve requests'})
    }
    try{
  
        const request=await PurchaseOrder.findById(orderId)
        if (!request){
            return res.status(404).json({message:"request not found"})
        }
        const approvingUser = await users.findOne({ name: adminName });
        if (!approvingUser) {
          return res.status(404).json({ message: "Approving user not found" });
        }
        request.Approvals=(request.Approvals||[]).filter(
            a=>a.admin!==adminName
        )

        const newDecision={
            admin:adminName,
            status:"More Information",
            comment:comment,
            timestamp:new Date()
        }

        request.Approvals.push(newDecision)
       
        const prev_Request=await request.save()
        MoreInformationAlert(prev_Request._id)
        return res.status(200).json({
            success:true,
            message:"successful operation"
        })

    }catch(error){
        console.error("Error in operation",error)
        res.status(500).json({success:false,message:"Error In processing "})
    }

}


const StaffResponse = async (req, res) => {
  try {
    const { id } = req.params;
    const { message, admin } = req.body;

    // Input validation
  
    if (!message || !admin) {
      return res.status(400).json({ success: false, message: "Missing required fields" });
    }

    // Fetch the purchase order
    const response = await PurchaseOrder.findById(id);
    if (!response) {
      return res.status(404).json({ success: false, message: "Purchase order not found" });
    }
   
    // Add the staff response
    const newStaffResponse = {
      admin,
      message,
      timestamps: new Date().toISOString() // optional: if you want to track time
    };

    response.staffResponse.push(newStaffResponse);
  
    // Save updated document
    const savedResponse = await response.save();

    // Trigger alert or notification
    StaffResponseAlert(response._id);

    // Send response
    return res.status(200).json({
      success: true,
      message: "Response added successfully",
      data: savedResponse.staffResponse // optional: return updated responses
    });

  } catch (error) {
    console.error("Error in StaffResponse:", error);
    return res.status(500).json({ success: false, message: "Internal server error" });
  }
};

const GetStaffResponses=async(req,res)=>{
    try{
        const {orderId}=req.query
        if(!orderId){
            return res.status(404).json({success:false,message:"document not found"})
        }
       
        const Request=await PurchaseOrder.findById(orderId)
        let ResponseList=Request.staffResponse.map(response=>{
            const plain=response.toObject()
            return plain
        })
        return res.status(200).json({success:true,data:ResponseList, message:"successsful Request"})
       
    }catch(error){
        console.error("Error in operation",error)
        res.status(500).json({success:false,message:"Error In processing "})

    }
}

// (Re)assign the approval chain of an existing order. New orders get theirs in
// createPurchaseOrder before they are saved; this is for repairs and backfills.
// Throws (NO_APPROVERS, missing order/requester, DB errors) instead of hiding failures.
const ValidatePendingApprovals = async (requestId) => {
  const order = await PurchaseOrder.findById(requestId).populate("staff");
  if (!order) throw new Error("Request not found");
  if (!order.staff) throw new Error(`Requester of order ${requestId} no longer exists`);

  const { pendingApprovals, route } = await computeApprovers({
    requester: order.staff,
    targetDepartment: order.targetDepartment,
  });
  order.PendingApprovals = pendingApprovals;
  await order.save();
  return { pendingApprovals, route };
};

const UnresolvedOrders = async (req, res) => {
  try {
    const { userId, Department, role } = req.user;
    const { page, limit, skip } = getPagination(req);
    const { date } = req.query;

    // Only fetch orders where this user is actually a pending reviewer — pushes
    // the bulk of the filtering into the DB instead of scanning every order.
    const query = { "PendingApprovals.Reviewer": userId };

    // ✅ Date filter (cleaned)
    const now = Date.now();
    const oneDay = 24 * 60 * 60 * 1000;

    if (date === "yesterday") {
      query.createdAt = {
        $gte: new Date(now - oneDay),
        $lte: new Date(now)
      };
    } else if (date === "Last 7 Days") {
      query.createdAt = {
        $gte: new Date(now - 7 * oneDay),
        $lte: new Date(now)
      };
    } else if (date === "Last 30 Days") {
      query.createdAt = {
        $gte: new Date(now - 30 * oneDay),
        $lte: new Date(now)
      };
    } else if (date === "Last 365 Days") {
      query.createdAt = {
        $gte: new Date(now - 365 * oneDay),
        $lte: new Date(now)
      };
    }

    // ❌ Block staff early (role enum stores lowercase "staff")
    if (role?.toLowerCase() === "staff") {
      return res.status(403).json({ message: "Not authorized" });
    }

    const Managers = [
      "Waste Management Manager",
      "Contracts_manager",
      "Financial_manager",
      "Environmental_lab_manager",
      "Facility Manager"
    ];

    const subordinates = [
      "Facility Manager",
      "Waste Management Supervisor",
      "lab_supervisor"
    ];

    // ✅ Fetch once (NO double pagination)
    const orders = await PurchaseOrder.find(query)
      .populate("staff", "-password -__v -role -canApprove -_id")
      .populate("PendingApprovals.Reviewer", "-password -__v")
      .populate("EditedBy", "-password -__v")
      .sort({ createdAt: -1 });

    // ✅ Role-based filtering
    let filteredOrders = orders;

    if (Managers.includes(role)) {
      filteredOrders = orders.filter(order => {
        if (!order.targetDepartment) {
          return order.staff?.Department === Department;
        }
        return order.targetDepartment === Department;
      });
    } else if (subordinates.includes(role)) {
      filteredOrders = orders.filter(order =>
        !Managers.includes(order.staff?.role)
      );
    }

    // ✅ Approval filtering (core logic)
    const actionableOrders = filteredOrders.filter(order => {
      if (!order.PendingApprovals || order.PendingApprovals.length === 0) {
        return false;
      }

      const minLevel = Math.min(...order.PendingApprovals.map(a => a.Level));

      return order.PendingApprovals.some(a => {
        const reviewerId =
          a.Reviewer?._id?.toString() || a.Reviewer?.toString();

        return a.Level === minLevel && reviewerId === userId.toString();
      });
    });

    // ✅ Pagination happens LAST (correct way)
    const total = actionableOrders.length;
    const paginatedOrders = actionableOrders.slice(skip, skip + limit);

    res.json({
      data: paginatedOrders,
      Pagination: getPagingData(total, page, limit)
    });

  } catch (error) {
    console.error("Error fetching unresolved orders:", error);
    res.status(500).json({ message: "There was an error" });
  }
};



const DeleteStaffResponse = async (req, res) => {
    try {
        const { id } = req.params;
        const { responseId } = req.query;

        if (!id) {
            return res.status(400).json({ success: false, message: "Document ID is required" });
        }
        if (!responseId) {
            return res.status(400).json({ success: false, message: "Response ID is required" });
        }

        const Request = await PurchaseOrder.findById(id);
        if (!Request) {
            return res.status(404).json({ success: false, message: "Document not found" });
        }

        // Convert to string for comparison if needed
        const responseIdStr = responseId.toString();
        
        // Filter out the response to be deleted
        const initialLength = Request.staffResponse.length;
        Request.staffResponse = Request.staffResponse.filter(response => {
            return response._id.toString() !== responseIdStr;
        });

        if (Request.staffResponse.length === initialLength) {
            return res.status(404).json({ 
                success: false, 
                message: "Response not found in document" 
            });
        }

        await Request.save();
        return res.status(200).json({ 
            success: true, 
            message: "Delete successful",
            data: Request.staffResponse 
        });

    } catch (error) {
        console.error("Error in DeleteStaffResponse:", error);
        res.status(500).json({ 
            success: false, 
            message: "Server error",
            error: error.message 
        });
    }
};


module.exports={StaffResponse,MoreInformation,ReviewedRequests,DeleteStaffResponse,
    GetStaffResponses,ValidatePendingApprovals,GetOverallMonthlyRequests,MonthlyStaffRequest,
    UpdateExistingRequest,UnresolvedOrders  };