
const express = require("express");

const router = express.Router();

const {
    getPendingWithdrawals,
    approveWithdrawal,
    rejectWithdrawal
} = require("../controllers/withdrawalController");

const authMiddleware = require("../middleware/authMiddleware");
const adminMiddleware = require("../middleware/adminMiddleware");

// All routes require admin authentication
router.use(authMiddleware);
router.use(adminMiddleware);

// Get all pending withdrawal requests
router.get("/pending", getPendingWithdrawals);

// Approve a withdrawal (simulation only)
router.patch("/:id/approve", approveWithdrawal);

// Reject a withdrawal
router.patch("/:id/reject", rejectWithdrawal);

module.exports = router;
