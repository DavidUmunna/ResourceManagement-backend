const mongoose=require("mongoose")

const {Schema}=mongoose


const InventoryLogsSchema= new Schema({
    Staff_Name:{
        type:String,
    },
    quantity:{
        type:Number
    },
    // The item's name, copied from the inventory list when the log is saved.
    // Older logs only have this free-text name and no `item` link.
    inventory_item:{
        type:String,
    },
    // The inventory item this log is for.
    item:{
        type:Schema.Types.ObjectId,
        ref:'InventoryItem',
        index:true,
    },
    // How many of the item this log has taken out of inventory stock right
    // now (0 once they are returned). Logs saved before stock was linked
    // to logs don't have it, and never change stock.
    stockTaken:{
        type:Number,
        min:0,
    },
    purpose:{
        type:String
    },
    status:{
        type:String, enum:['pending','returned','completed']
    },
    category:{
        type:String,
        
        enum: {
        values: ['procurement_items','lab_items',"HSE_materials","Office_items"],
        message: 'Invalid category'
        }
    },
    Department:{
        type:String,
        
        enum:{
            values:["waste_management_dep","PVT","Environmental_lab_dep","accounts_dep","Human resources","Administration","IT","HSE_dep","Procurement_department","Contracts_Department","BD_Department","Engineering_Department"],
            message:"Department is invalid"
        }
    }


},{timestamps:true})

module.exports=mongoose.model("InventoryLogs",InventoryLogsSchema)