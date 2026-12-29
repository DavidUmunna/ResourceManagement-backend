const express = require('express')
const router = express.Router();
const invetoryItem = require('../../models/inventory');
const auth= require('../../middlewares/check-auth');
const InventoryItem = require('../../models/inventory');
const Activity=require("../../models/Activity");
const { getPagination, getPagingData } = require('../../Global_Functions/pagination');
const { categoryFilterFor, narrowToCategory } = require('../../constants/inventory.constants');
const { searchAcross } = require('../../Global_Functions/textSearch');

// What the Inventory Management search box looks in.
const ITEM_SEARCH_FIELDS = ['name', 'sku', 'category'];


function generateSKU(name) {
    if (name&& typeof name !== "string") return
    const prefix = name.substring(0, 3).toUpperCase(); 
    const unique = Date.now().toString().slice(-5);    
    return `${prefix}-${unique}`;     
}  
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

router.get('/:Department', auth, async (req, res) => {
    try {
        const {page,limit,skip}=getPagination(req);
        const {Department}=req.params
        const filter=categoryFilterFor(req.user, Department)
        // Search and category apply to every page, not just the one on screen.
        narrowToCategory(filter, req.query.category)
        const matches = searchAcross(ITEM_SEARCH_FIELDS, req.query.search)
        if (matches) filter.$or = matches

      const [total,items] = await Promise.all([
        InventoryItem.countDocuments(filter),
        InventoryItem.find(filter)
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
      
      res.status(500).json({ success: false, message: 'Server Error' });
    }
});

 

router.post('/', auth, async (req, res) => {
  try {
    const { name, category, quantity, AddedBy } = req.body;
    const sku=generateSKU(name)
    const newItem = new InventoryItem({
      name,
      category,
      quantity,
      
      sku,
      AddedBy: AddedBy
    });
    await Activity.create({
        action: 'Created',
        itemId: newItem._id,
        itemName: newItem.name,
        quantity: newItem.quantity,
        category:newItem.category,
        AddedBy: req.user.name,
        userName: req.user.name
      });

    

    await newItem.save();
    res.status(201).json({ success: true, data: newItem });
  } catch (err) {
   
    if (err.name === 'ValidationError') {
      return res.status(400).json({ 
        success: false, 
        message: Object.values(err.errors).map(val => val.message) 
      });
    }
    res.status(500).json({ success: false, message: 'Server Error' });
  }
});

router.put("/:id",auth,async(req,res)=>{
    try{
        // `quantity` is a signed change (+N / -N), not the new total.
        const raw = req.body?.quantity;
        const change = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : raw;
        if (!Number.isInteger(change) || change === 0) {
            return res.status(400).json({ error: 'quantity must be a non-zero whole number' });
        }

        // One atomic update, so concurrent requests (e.g. a typed edit and a
        // "+" click sent together) can't overwrite each other. Stock never
        // goes below 0. We get the old document back to work out how much
        // actually changed.
        const before = await InventoryItem.findOneAndUpdate(
            { _id: req.params.id },
            [{ $set: {
                quantity: { $max: [0, { $add: ['$quantity', change] }] },
                updatedAt: '$$NOW',
            } }],
            { new: false, lean: true }
        );
        if (!before) return res.status(404).json({ error: 'Item not found' });

        const after = Math.max(0, before.quantity + change);
        const applied = after - before.quantity;

        // Log what actually happened (e.g. removing 10 from 3 logs 3).
        if (applied !== 0) {
            await Activity.create({
              action: applied > 0 ? 'Added' : 'Removed',
              itemId: before._id,
              itemName: before.name,
              quantity: Math.abs(applied),
              category: before.category,
              user: req.user.userId,
              userName: req.user.name
            });
        }

        res.json({ data: { ...before, quantity: after } });
    }catch(error){
        console.error("error originated from update quantity:",error)
        res.status(500).json({message:"server error"})

    }

})
router.delete('/:id', auth, async (req, res) => {
  try {
    const deletedItem = await InventoryItem.findByIdAndDelete(req.params.id);
    
    if (!deletedItem) {
      return res.status(404).json({ success: false, message: 'Item not found' });
    }

    res.json({ success: true, message:"deleted successfully" });
  } catch (err) {
    console.error(err)
    res.status(500).json({ success: false, message: 'Server Error' });
  }
});






module.exports=router;