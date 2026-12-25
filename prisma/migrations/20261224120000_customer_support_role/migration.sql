-- Customer support workspace role: team members who only manage the support portal.
ALTER TYPE "Role" ADD VALUE IF NOT EXISTS 'CUSTOMER_SUPPORT';
