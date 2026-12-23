const inventorylogs=require("../../models/inventory_logs");
const inventory_logs = require('../../models/inventory_logs');
const InventoryItem = require('../../models/inventory');
const mongoose = require('mongoose');
const { categoryFilterFor, narrowToCategory } = require('../../constants/inventory.constants');
const { searchAcross } = require('../../Global_Functions/textSearch');
const { StockError, stockHeldBy, planStockChange, takeStock, returnStock } = require('../../services/inventoryStock.service');
const express=require("express")
const {getPagination,getPagingData}=require("../../Global_Functions/pagination")
const ExcelJS=require("exceljs")
const auth = require('../../middlewares/check-auth');
const router=express.Router()
const csrf=require("csurf")
const csrfProtection=csrf({cookie:true})

router.get('/categories', auth, async (req, res) => {
    try {
      // Return your predefined categories
      const categories=[{ _id:1,name:'procurement_items'},{ _id:2,name:'lab_items'},{ _id:3,name:'HSE_materials'},{_id:4,name:'Office_items'}]
      
      res.json({ 
        success: true, 
        data: {categories}
      });
    } catch (err) {
      res.status(500).json({ success: false, message: 'Failed to fetch categories' });
    }
});
const LOG_STATUSES = ['pending', 'returned', 'completed'];
const LOG_SEARCH_FIELDS = ['Staff_Name', 'inventory_item', 'purpose', 'category', 'status', 'Department'];

// Adds the list page's search box, status and category filters to a log
// query, so they cover every page of logs, not just the one on screen.
function applyLogFilters(filter, { search, status, category } = {}) {
  if (typeof status === 'string' && LOG_STATUSES.includes(status)) filter.status = status;
  narrowToCategory(filter, category);
  const matches = searchAcross(LOG_SEARCH_FIELDS, search);
  if (matches) filter.$or = matches;
  return filter;
}

const QUANTITY_ERROR = 'Quantity must be a whole number of at least 1';

// A log's quantity as a whole number of at least 1, or null when it isn't one.
function parseQuantity(raw) {
  const value = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : raw;
  return Number.isInteger(value) && value >= 1 ? value : null;
}

// Answers for the errors a log change can end in.
function sendLogError(res, error, label) {
  if (error instanceof StockError) {
    return res.status(400).json({ success:false, message:error.message })
  }
  if (error.name === 'ValidationError') {
    return res.status(400).json({ success:false, message:Object.values(error.errors).map(e => e.message).join(', ') })
  }
  if (error.name === 'DocumentNotFoundError') {
    return res.status(409).json({ success:false, message:'Someone else changed or deleted this log at the same time. Reload and try again.' })
  }
  console.error(label, error)
  return null
}

// Looks up the inventory item a log points to. Returns the item, or an
// error message when the id is missing, malformed or unknown.
async function findInventoryItem(itemId) {
  if (!itemId) return { error: 'Pick an item from the inventory list' };
  if (!mongoose.isValidObjectId(itemId)) return { error: 'That inventory item does not exist' };
  const item = await InventoryItem.findById(itemId).select('name category').lean();
  if (!item) return { error: 'That inventory item does not exist' };
  return { item };
}

// The items the log form can pick from, for the signed-in user's department.
router.get('/items', auth, async (req, res) => {
  try {
    const filter = categoryFilterFor(req.user, req.user?.Department);
    const items = await InventoryItem.find(filter)
      .select('name category sku quantity')
      .sort({ category: 1, name: 1 })
      .lean();
    res.json({ success: true, data: items });
  } catch (err) {
    console.error('from inventory log items:', err);
    res.status(500).json({ success: false, message: 'Failed to fetch inventory items' });
  }
});

router.post('/create', auth, csrfProtection, async(req,res)=>{
  try{

    const {Staff_Name, quantity: rawQuantity, item: itemId, purpose,status,Department}=req.body

    const quantity = parseQuantity(rawQuantity)
    if (quantity === null) return res.status(400).json({ success:false, message:QUANTITY_ERROR })

    // The item, its name and its category all come from the inventory list,
    // not from what was typed.
    const { item, error } = await findInventoryItem(itemId)
    if (error) return res.status(400).json({ success:false, message:error })

    const new_log=new inventorylogs({
      Staff_Name,
      quantity,
      item: item._id,
      inventory_item: item.name,
      purpose,
      // A log without a status is items going out.
      status: status || 'pending',
      category: item.category,
      // A blank department ("Select Department") is not given, not invalid.
      Department: Department || undefined
    })
    new_log.stockTaken = stockHeldBy(new_log)

    // Check the log first, so a bad field leaves stock alone.
    await new_log.validate()
    if (new_log.stockTaken) await takeStock(item._id, new_log.stockTaken, req.user)
    try {
      await new_log.save()
    } catch (saveError) {
      if (new_log.stockTaken) await returnStock(item._id, new_log.stockTaken, req.user)
      throw saveError
    }

    res.status(200).json({success:true,message:"log created successfully",data:new_log})
  }catch(error){
    if (sendLogError(res, error, 'error from inventory log create:')) return
    res.status(500).json({success:false,message:"log creation unsuccessfully"})
  }
})

router.get("/",auth,async(req,res)=>{
  try{
        const {page,skip,limit}=getPagination(req)
        
        const filter=categoryFilterFor(req.user, req.user?.Department)
        
          
  
      const [total,items] = await Promise.all([
        inventorylogs.countDocuments(filter),
        inventorylogs.find(filter)
        .sort({ createdAt: -1, _id: -1 })
        .lean()
        .skip(skip)
        .limit(limit)
    
    ]);
      if(!items){
        res.status(404).json({success:false,message:"no  items available"})
      }
  
        res.json({ success: true, data: items,Pagination:getPagingData(total,page,limit) });
    } catch (err) {
      console.error("from inventory get:",err)
      res.status(500).json({ success: false, message: 'Server Error' });
    }
  
})

router.put("/:id",auth,csrfProtection,async(req,res)=>{
   try{
    const id=req.params.id
    const {Staff_Name, quantity: rawQuantity, item: itemId, purpose ,status,Department}=req.body

    if (!mongoose.isValidObjectId(id)) return res.status(404).json({success:false, message:"log not found"})
    const inventory_log_item=await inventory_logs.findById(id)
    if (!inventory_log_item) return res.status(404).json({success:false, message:"log not found"})

    // What the log holds out of stock before this change. Older logs
    // (no stockTaken) were never linked to stock and don't move it.
    const tracksStock = inventory_log_item.stockTaken != null
    const before = { item: inventory_log_item.item, amount: inventory_log_item.stockTaken || 0 }

    if (Staff_Name){
      inventory_log_item.Staff_Name=Staff_Name
    }
    if (rawQuantity !== undefined && rawQuantity !== null && rawQuantity !== '') {
      const quantity = parseQuantity(rawQuantity)
      if (quantity === null) return res.status(400).json({ success:false, message:QUANTITY_ERROR })
      inventory_log_item.quantity=quantity
    }
    // Changing the item re-copies its name and category from the inventory
    // list. Leaving it out keeps the log's current item (older logs that
    // only have a typed name keep that name).
    if(itemId){
      const { item, error } = await findInventoryItem(itemId)
      if (error) return res.status(400).json({ success:false, message:error })
      inventory_log_item.item=item._id
      inventory_log_item.inventory_item=item.name
      inventory_log_item.category=item.category
    }
    if(status){
      inventory_log_item.status=status
    }
    if(purpose!==undefined){
      inventory_log_item.purpose=purpose
    }
    if(Department){
      
      inventory_log_item.Department=Department
    }

    await inventory_log_item.validate()

    // A change of quantity, item or status moves stock by the difference:
    // returning items puts them back, more items or another item takes more.
    let plan = { take: null, give: null }
    if (tracksStock) {
      inventory_log_item.stockTaken = stockHeldBy(inventory_log_item)
      plan = planStockChange(before, { item: inventory_log_item.item, amount: inventory_log_item.stockTaken })
    }

    // Take first: if there isn't enough, nothing has changed yet.
    if (plan.take) await takeStock(plan.take.item, plan.take.amount, req.user)
    try {
      // Saves only if nobody changed the log since it was read, so two
      // edits at once can't both move its stock.
      inventory_log_item.$where = { updatedAt: inventory_log_item.updatedAt ?? null }
      await inventory_log_item.save()
    } catch (saveError) {
      if (plan.take) await returnStock(plan.take.item, plan.take.amount, req.user)
      throw saveError
    }
    if (plan.give) await returnStock(plan.give.item, plan.give.amount, req.user)

    res.status(200).json({success:true, message:"update was successful", data:inventory_log_item})

   }catch(error){
      if (sendLogError(res, error, 'error originated from inventory route PUT')) return
      res.status(500).json({success:false, message:"update was unsuccessful"})
   }
})

router.delete("/:id",auth,csrfProtection,async(req,res)=>{
    try{
        if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ success:false, message: "log not found" })
        const DeletedInventoryLog=await inventorylogs.findByIdAndDelete(req.params.id)

        if (!DeletedInventoryLog) {
              return res.status(404).json({ success:false, message: "log not found" });
            }
        // Items a deleted log still held go back into stock.
        const { item, stockTaken } = DeletedInventoryLog
        if (item && stockTaken > 0) await returnStock(item, stockTaken, req.user)
        res.status(200).json({success:true,message:"delete was successful"})
    }catch(error){
        console.error("error from delete end:",error)
        res.status(500).json({success:false,message:"server error"})
    }


})

router.get('/:Department', auth, async (req, res) => {
    try {
        const {page,limit,skip}=getPagination(req);
        const {Department}=req.params
        const filter=applyLogFilters(categoryFilterFor(req.user, Department), req.query)

      const [total,items] = await Promise.all([
        inventory_logs.countDocuments(filter),
        inventory_logs.find(filter)
        .sort({ createdAt: -1, _id: -1 })
        .lean()
        .skip(skip)
        .limit(limit)
    
    ]);
  
        res.json({ success: true, data: items,Pagination:getPagingData(total,page,limit) });
    } catch (err) {
      console.error("from inventory get:",err)
      res.status(500).json({ success: false, message: 'Server Error' });
    }
});


router.post("/export", auth, async(req,res)=>{
    try{
        const {startDate,endDate, status,filename, category}=req.body

        const start=new Date(startDate)
        const end=new Date(endDate)
        if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) {
          return res.status(400).json({ success:false, message:'Pick a valid date range' })
        }
        // The picker sends the end day at midnight: include that whole day.
        end.setHours(23,59,59,999)

        const query=applyLogFilters(categoryFilterFor(req.user, req.user?.Department), { status, category })
        query.createdAt={ $gte:start, $lte:end }

        const current_inventory_log=await inventory_logs.find(query).sort({ createdAt: -1 })
        const sanitizedFileName=(typeof filename==="string" && filename.trim()
          ? filename.trim() : 'inventory_logs').replace(/[^a-zA-Z0-9-_]/g,'_')
        const timestamp=Date.now()
     

        res.setHeader('Cache-Control', 'no-store');

      
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
        res.setHeader('Content-Disposition', `attachment; filename=${sanitizedFileName}-${timestamp}.xlsx`)
          const workbook=new ExcelJS.Workbook()
          const worksheet=workbook.addWorksheet('Inventory logs')

          worksheet.columns=[
            {header: 'Staff Name', key:'Staff_Name',width:20},
            {header: 'Department', key:'Department',width:26},
            {header: 'Inventory Item', key:'inventory_item',width:20},
            {header: 'Quantity', key:'quantity',width:20},
            {header: 'Status', key:'status',width:20},
            {header: 'Purpose', key:'purpose',width:20},
            {header: 'Category', key:'category',width:20},
            {header: 'Date Created', key:'createdAt',width:20},
            {header: 'Date Updated', key:'updatedAt',width:20}
          ];
          current_inventory_log.forEach(entry=>{
            worksheet.addRow({
              Staff_Name:entry.Staff_Name,
              Department:entry.Department,
              inventory_item:entry.inventory_item,
              quantity:entry.quantity,
              status:entry.status,
              purpose:entry.purpose,
              category:entry.category,
              createdAt:entry.createdAt,
              updatedAt:entry.updatedAt
            })
          })
          res.status(200);
          await workbook.xlsx.write(res);
          res.end();       
    }catch(error){
        console.error('Export error:', error);
        res.status(500).json({ message: 'Error exporting skip data.' });
    }
})





module.exports=router;