// Roles with full access to the whole app: everything global_admin can do, Directors can do.
// Every permission list or check that grants global_admin something should use these.
// (Being routed purchase orders to approve is a duty, not access: see approverRouting.service.)
const SUPER_ADMIN_ROLES = ['global_admin', 'Director'];

const isSuperAdmin = (userOrRole) =>
  SUPER_ADMIN_ROLES.includes(typeof userOrRole === 'string' ? userOrRole : userOrRole?.role);

module.exports = { SUPER_ADMIN_ROLES, isSuperAdmin };
