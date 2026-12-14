'use strict';

/**
 * Who has to approve a purchase order. Worked out BEFORE the order is saved, so
 * an order can never exist without an approval chain.
 *
 * Tiers, first non-empty wins (the requester never approves their own order):
 *   1. department   — managers of the target department (or the requester's own)
 *                     plus second-level approvers (HR, internal audit), not on leave
 *   2. company      — anyone who can approve and is not on leave
 *   3. global_admin — last resort: global admins who can approve, even if on leave,
 *                     so a request is never stuck because everyone is away
 * If all three are empty the order is refused (NoApproversError).
 */

const User = require('../models/users_');
const PurchaseOrder = require('../models/PurchaseOrder');

const SECOND_LEVEL_ROLES = ['human_resources', 'internal_auditor'];
const MANAGER_ROLES = [
  'Waste Management Manager',
  'Contracts_manager',
  'Financial_manager',
  'Environmental_lab_manager',
  'Facility Manager',
];
const ON_LEAVE = 'On-Leave';

class NoApproversError extends Error {
  constructor() {
    super('No one is available to approve this request.');
    this.code = 'NO_APPROVERS';
  }
}

const toPendingApprovals = (approvers) =>
  approvers.map((u) => ({ Reviewer: u._id, Level: SECOND_LEVEL_ROLES.includes(u.role) ? 2 : 1 }));

/**
 * @param {{ requester: { _id, role, Department }, targetDepartment?: string }} args
 * @returns {Promise<{ pendingApprovals: Array<{Reviewer, Level}>, route: 'department'|'company'|'global_admin' }>}
 * @throws {NoApproversError} when nobody at all can approve
 */
async function computeApprovers({ requester, targetDepartment }) {
  if (!requester || !requester._id) throw new Error('computeApprovers: requester is required');

  const requesterId = String(requester._id);
  const department = targetDepartment || requester.Department;

  // Only users who can approve are ever eligible: the approve route refuses anyone else.
  const candidates = (await User.find({ canApprove: true }).select('_id role Department WorkStatus').lean())
    .filter((u) => String(u._id) !== requesterId);
  const available = candidates.filter((u) => u.WorkStatus !== ON_LEAVE);

  const departmental = available.filter((u) => {
    // A Facility Manager does not approve a Waste Management Manager's request.
    if (requester.role === 'Waste Management Manager' && u.role === 'Facility Manager') return false;
    const isDepartmentManager = u.Department === department && MANAGER_ROLES.includes(u.role);
    return isDepartmentManager || SECOND_LEVEL_ROLES.includes(u.role);
  });
  if (departmental.length) return { pendingApprovals: toPendingApprovals(departmental), route: 'department' };

  if (available.length) return { pendingApprovals: toPendingApprovals(available), route: 'company' };

  const globalAdmins = candidates.filter((u) => u.role === 'global_admin');
  if (globalAdmins.length) return { pendingApprovals: toPendingApprovals(globalAdmins), route: 'global_admin' };

  throw new NoApproversError();
}

// Orders still waiting on approvals (an approver can also act while more information is requested).
const OPEN_STATUSES = ['Pending', 'More Information'];

/**
 * Someone lost the right to approve: take them off every open order's approval chain.
 * If they were the last one left, the order gets a fresh chain: an empty chain would
 * count as fully approved. Orders that cannot be given anyone keep their chain and are
 * reported, so they are never silently waved through.
 * @returns {Promise<{ removed: number, reassigned: number, failed: Array<{ id, orderNumber, error }> }>}
 */
async function removeApproverFromOpenOrders(userId) {
  const orders = await PurchaseOrder.find({ status: { $in: OPEN_STATUSES }, 'PendingApprovals.Reviewer': userId })
    .populate('staff', '_id role Department');

  const result = { removed: 0, reassigned: 0, failed: [] };
  for (const order of orders) {
    try {
      const remaining = order.PendingApprovals.filter((p) => String(p.Reviewer) !== String(userId));
      const reassign = remaining.length === 0;
      if (reassign) {
        if (!order.staff) throw new Error('requester no longer exists');
        const { pendingApprovals } = await computeApprovers({ requester: order.staff, targetDepartment: order.targetDepartment });
        order.PendingApprovals = pendingApprovals;
      } else {
        order.PendingApprovals = remaining;
      }
      await order.save();
      result[reassign ? 'reassigned' : 'removed']++;
    } catch (err) {
      result.failed.push({ id: String(order._id), orderNumber: order.orderNumber, error: err.message });
    }
  }
  return result;
}

module.exports = {
  computeApprovers,
  removeApproverFromOpenOrders,
  NoApproversError,
  SECOND_LEVEL_ROLES,
  MANAGER_ROLES,
};
