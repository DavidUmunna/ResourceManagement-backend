const { SUPER_ADMIN_ROLES } = require('./access.constants');

// Roles that see every inventory category, whatever their department.
// Must match the admin entries of ALL_CATEGORY_ROLES in the frontend
// (pages/inventorymanagement/categoryAccess.js).
const ALL_CATEGORY_ROLES = ['admin', ...SUPER_ADMIN_ROLES, 'procurement_officer', 'human_resources'];

// The only category a department's staff see. Other departments see all.
const DEPARTMENT_CATEGORY = {
  HSE_dep: 'HSE_materials',
  Environmental_lab_dep: 'lab_items',
  Administration: 'Office_items',
};

// Mongo filter on `category` for a department, ignored for ALL_CATEGORY_ROLES.
function categoryFilterFor(user, department) {
  if (ALL_CATEGORY_ROLES.includes(user?.role)) return {};
  const category = DEPARTMENT_CATEGORY[department];
  return category ? { category } : {};
}

// Narrows a list filter to the category picked on the page. A department
// limited to one category can't widen it this way: asking for another
// category matches nothing.
function narrowToCategory(filter, category) {
  if (typeof category !== 'string' || !category || category === 'All') return filter;
  if (filter.category && filter.category !== category) filter._id = null;
  else filter.category = category;
  return filter;
}

module.exports = { ALL_CATEGORY_ROLES, DEPARTMENT_CATEGORY, categoryFilterFor, narrowToCategory };
