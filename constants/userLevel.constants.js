// A staff member's level in the organisation, set by hand from the Users panel.
// Starts empty (null) for everyone; nothing fills it in automatically.
// Separate from users.leaveCategory, which decides annual leave and is filled from HR's staff sheet.
// Keep in step with the frontend's src/constants/userLevels.js.
const UserLevel = {
  SENIOR_MANAGER: 'SENIOR_MANAGER',
  MANAGER: 'MANAGER',
  ASSISTANT_MANAGER: 'ASSISTANT_MANAGER',
  SENIOR_STAFF: 'SENIOR_STAFF',
  JUNIOR_STAFF: 'JUNIOR_STAFF',
};

const USER_LEVELS = Object.values(UserLevel);

const USER_LEVEL_LABELS = {
  SENIOR_MANAGER: 'Senior Manager',
  MANAGER: 'Manager',
  ASSISTANT_MANAGER: 'Assistant Manager',
  SENIOR_STAFF: 'Senior Staff',
  JUNIOR_STAFF: 'Junior Staff',
};

module.exports = { UserLevel, USER_LEVELS, USER_LEVEL_LABELS };
