
const mongoose = require("mongoose");

const Wallet = require("../models/Wallet");
const Withdrawal = require("../models/Withdrawal");
const WalletTransaction = require("../models/WalletTransaction");
const AuditLog = require("../models/AuditLog");
const { runTransaction } = require("../utils/transaction");

// Create a withdrawal request
const createWithdrawal = async (req, res) => {
    const {
        amountPaise,
        payoutMethod,
        payoutDetails,
        idempotencyKey
    } = req.body;

    if (
        !Number.isSafeInteger(amountPaise) ||
        amountPaise <= 0 ||
        amountPaise > 100000
    ) {
        return res.status(400).json({
            success: false,
            message: "Invalid withdrawal amount"
        });
    }

    if (!["UPI", "BANK_TRANSFER"].includes(payoutMethod)) {
        return res.status(400).json({
            success: false,
            message: "Invalid payout method"
        });
    }

    if (
        !payoutDetails ||
        typeof payoutDetails !== "object" ||
        Array.isArray(payoutDetails)
    ) {
        return res.status(400).json({
            success: false,
            message: "Valid payout details are required"
        });
    }

    if (
        typeof idempotencyKey !== "string" ||
        idempotencyKey.trim().length < 8 ||
        idempotencyKey.trim().length > 100
    ) {
        return res.status(400).json({
            success: false,
            message: "Invalid idempotency key"
        });
    }

    const session = await mongoose.startSession();

    try {
        let result;

        await session.withTransaction(async () => {
            const existing = await Withdrawal.findOne({
                user: req.user._id,
                idempotencyKey: idempotencyKey.trim()
            }).session(session);

            if (existing) {
                result = {
                    duplicate: true,
                    withdrawal: existing
                };
                return;
            }

            const wallet = await Wallet.findOne({
                user: req.user._id
            }).session(session);

            if (!wallet) {
                throw new Error("Wallet not found");
            }

            if (wallet.status !== "ACTIVE") {
                throw new Error("Wallet is not active");
            }

            const updatedWallet = await Wallet.findOneAndUpdate(
                {
                    _id: wallet._id,
                    user: req.user._id,
                    status: "ACTIVE",
                    availableBalancePaise: { $gte: amountPaise }
                },
                {
                    $inc: {
                        availableBalancePaise: -amountPaise,
                        pendingBalancePaise: amountPaise
                    }
                },
                {
                    new: true,
                    session
                }
            );

            if (!updatedWallet) {
                throw new Error("Insufficient wallet balance");
            }

            const [withdrawal] = await Withdrawal.create(
                [{
                    user: req.user._id,
                    wallet: wallet._id,
                    amountPaise,
                    payoutMethod,
                    payoutDetails,
                    status: "PENDING",
                    idempotencyKey: idempotencyKey.trim()
                }],
                { session }
            );

            await WalletTransaction.create(
                [{
                    wallet: wallet._id,
                    user: req.user._id,
                    type: "WITHDRAWAL_HOLD",
                    amountPaise,
                    balanceAfterPaise:
                        updatedWallet.availableBalancePaise,
                    description: "Withdrawal request created",
                    referenceId: withdrawal._id
                }],
                { session }
            );

            await AuditLog.create(
                [{
                    actor: req.user._id,
                    action: "WITHDRAWAL_CREATED",
                    entityType: "Withdrawal",
                    entityId: withdrawal._id,
                    details: {
                        amountPaise,
                        payoutMethod
                    },
                    ipAddress: req.ip
                }],
                { session }
            );

            result = {
                duplicate: false,
                withdrawal
            };
        });

        return res.status(result.duplicate ? 200 : 201).json({
            success: true,
            message: result.duplicate
                ? "Withdrawal request already exists"
                : "Withdrawal request created successfully",
            duplicate: result.duplicate,
            withdrawal: {
                id: result.withdrawal._id,
                amountPaise: result.withdrawal.amountPaise,
                payoutMethod: result.withdrawal.payoutMethod,
                status: result.withdrawal.status,
                createdAt: result.withdrawal.createdAt
            }
        });

    } catch (error) {
        console.error("Create withdrawal error:", error);

        if (error.code === 11000) {
            return res.status(409).json({
                success: false,
                message: "Duplicate withdrawal request"
            });
        }

        const statusCode =
            error.message === "Insufficient wallet balance" ? 400 :
            error.message === "Wallet not found" ? 404 :
            error.message === "Wallet is not active" ? 403 : 500;

        return res.status(statusCode).json({
            success: false,
            message: statusCode === 500
                ? "Unable to create withdrawal request"
                : error.message
        });

    } finally {
        await session.endSession();
    }
};

// Get withdrawal history
const getWithdrawals = async (req, res) => {
    try {
        const page = Math.max(1, parseInt(req.query.page, 10) || 1);
        const limit = Math.min(
            50,
            Math.max(1, parseInt(req.query.limit, 10) || 10)
        );

        const filter = { user: req.user._id };

        const [withdrawals, total] = await Promise.all([
            Withdrawal.find(filter)
                .select("-payoutDetails")
                .sort({ createdAt: -1 })
                .skip((page - 1) * limit)
                .limit(limit)
                .lean(),

            Withdrawal.countDocuments(filter)
        ]);

        return res.status(200).json({
            success: true,
            pagination: {
                page,
                limit,
                total,
                totalPages: Math.ceil(total / limit)
            },
            withdrawals
        });

    } catch (error) {
        console.error("Get withdrawals error:", error);

        return res.status(500).json({
            success: false,
            message: "Unable to fetch withdrawals"
        });
    }
};

// Get all pending withdrawal requests (Admin only)
const getPendingWithdrawals = async (req, res) => {
    try {
        const withdrawals = await Withdrawal.find({
            status: "PENDING"
        })
            .select("-payoutDetails")
            .populate("user", "name email")
            .sort({ createdAt: 1 })
            .lean();

        return res.status(200).json({
            success: true,
            count: withdrawals.length,
            withdrawals
        });

    } catch (error) {
        console.error("Get pending withdrawals error:", error);

        return res.status(500).json({
            success: false,
            message: "Unable to fetch pending withdrawals"
        });
    }
};

// Approve or reject a withdrawal (simulation only)
const processWithdrawal = async (req, res, newStatus) => {
    const { id } = req.params;

    if (!mongoose.isValidObjectId(id)) {
        return res.status(400).json({
            success: false,
            message: "Invalid withdrawal ID"
        });
    }

    const session = await mongoose.startSession();

    try {
        let processedWithdrawal;

        await session.withTransaction(async () => {
            const withdrawal = await Withdrawal.findOne({
                _id: id,
                status: "PENDING"
            }).session(session);

            if (!withdrawal) {
                const existing = await Withdrawal.findById(id)
                    .session(session);

                if (!existing) {
                    throw new Error("Withdrawal not found");
                }

                throw new Error("Withdrawal already processed");
            }

            const amountPaise = withdrawal.amountPaise;

            // Update the user's wallet
            const walletUpdate = {
                $inc: {
                    pendingBalancePaise: -amountPaise
                }
            };

            // Rejected requests return funds to available balance
            if (newStatus === "REJECTED") {
                walletUpdate.$inc.availableBalancePaise = amountPaise;
            }

            const updatedWallet = await Wallet.findOneAndUpdate(
                {
                    _id: withdrawal.wallet,
                    pendingBalancePaise: { $gte: amountPaise }
                },
                walletUpdate,
                {
                    new: true,
                    session
                }
            );

            if (!updatedWallet) {
                throw new Error("Unable to update wallet balance");
            }

            // Change withdrawal status only if still pending
            const updatedWithdrawal = await Withdrawal.findOneAndUpdate(
                {
                    _id: id,
                    status: "PENDING"
                },
                {
                    $set: {
                        status: newStatus,
                        processedAt: new Date()
                    }
                },
                {
                    new: true,
                    session
                }
            );

            if (!updatedWithdrawal) {
                throw new Error("Withdrawal already processed");
            }

            // Record released amount for rejected requests
            if (newStatus === "REJECTED") {
                await WalletTransaction.create(
                    [{
                        wallet: withdrawal.wallet,
                        user: withdrawal.user,
                        type: "WITHDRAWAL_RELEASE",
                        amountPaise,
                        balanceAfterPaise:
                            updatedWallet.availableBalancePaise,
                        description: "Rejected withdrawal amount released",
                        referenceId: withdrawal._id
                    }],
                    { session }
                );
            }

            // Record admin action
            await AuditLog.create(
                [{
                    actor: req.user._id,
                    action: newStatus === "APPROVED"
                        ? "WITHDRAWAL_APPROVED"
                        : "WITHDRAWAL_REJECTED",
                    entityType: "Withdrawal",
                    entityId: withdrawal._id,
                    details: {
                        amountPaise,
                        previousStatus: "PENDING",
                        newStatus
                    },
                    ipAddress: req.ip
                }],
                { session }
            );

            processedWithdrawal = updatedWithdrawal;
        });

        return res.status(200).json({
            success: true,
            message: newStatus === "APPROVED"
                ? "Withdrawal approved successfully (simulated)"
                : "Withdrawal rejected and balance released",
            withdrawal: {
                id: processedWithdrawal._id,
                amountPaise: processedWithdrawal.amountPaise,
                status: processedWithdrawal.status,
                processedAt: processedWithdrawal.processedAt
            }
        });

    } catch (error) {
        console.error("Process withdrawal error:", error);

        const statusCode =
            error.message === "Withdrawal not found" ? 404 :
            error.message === "Withdrawal already processed" ? 409 :
            error.message === "Unable to update wallet balance" ? 400 : 500;

        return res.status(statusCode).json({
            success: false,
            message: statusCode === 500
                ? "Unable to process withdrawal"
                : error.message
        });

    } finally {
        await session.endSession();
    }
};

const approveWithdrawal = (req, res) =>
    processWithdrawal(req, res, "APPROVED");

const rejectWithdrawal = (req, res) =>
    processWithdrawal(req, res, "REJECTED");

module.exports = {
    createWithdrawal,
    getWithdrawals,
    getPendingWithdrawals,
    approveWithdrawal,
    rejectWithdrawal
};

