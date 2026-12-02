import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  OnModuleInit,
} from "@nestjs/common";
import { InjectDataSource, InjectRepository } from "@nestjs/typeorm";
import { createHash, randomUUID } from "crypto";
import { Brackets, DataSource, EntityManager, Repository } from "typeorm";
import { AccountProfile } from "../account-profiles/account-profile.entity";
import { AdditionalSettingService } from "../additional-settings/additional-setting.service";
import { Branch } from "../branches/branch.entity";
import { BranchCounter } from "../branches/entities/branch-counter.entity";
import { assertCounterBelongsToBranch } from "../branches/branch-counter.access";
import { SelectOption } from "../category-options/category-option.entity";
import { Counter } from "../counters/counter.entity";
import { DayEndStartProcessService } from "../day-end-start-process/day-end-start-process.service";
import { PartyProfile } from "../party-profiles/party-profile.entity";
import { PartyProfileService } from "../party-profiles/party-profile.service";
import { WorkflowStatus } from "../common/enums/workflow-status.enum";
import { loadEntitySnapshot, buildEntitySnapshot } from "../common/snapshot/entity-snapshot.util";
import { TransactionReferenceSnapshotValue } from "../transactions/types/transaction-snapshot.types";
import {
  TransactionStatus,
  TransactionType,
  TransactionPaymentMethod,
  isNonChequeBankPaymentMethod,
  isTransactionPaymentMethod,
} from "../transactions/transactions.enums";
import { Transaction } from "../transactions/entities/transaction.entity";
import { TransactionPayment } from "../transactions/entities/transaction-payment.entity";
import { User } from "../users/user.entity";
import {
  AdvanceApplicationPayloadDto,
  AvailableAdvanceQueryDto,
  CreateAdviceVoucherDto,
  CreateDepositWithdrawalVoucherDto,
  CreateJournalVoucherDto,
  CreatePartyVoucherDto,
  CreateVoucherItemDto,
  HonourAdviceVoucherDto,
  OutstandingBillsQueryDto,
  VoucherListQueryDto,
} from "./dto/voucher.dto";
import {
  RecordVoucherPrintDto,
  VoucherPrintCopyType,
} from "./dto/record-voucher-print.dto";
import {
  AccountingVoucher,
  AccountingVoucherItem,
  AccountingVoucherLog,
  VoucherAdvanceApplication,
} from "./entities";
import {
  VoucherAccountMode,
  VoucherAdvanceApplicationState,
  VoucherAdviceRole,
  VoucherAdviceStatus,
  VoucherEntryDirection,
  VoucherItemTypeValue,
  VoucherLogAction,
  VOUCHER_ITEM_TYPE_LABELS,
  VoucherType,
  VOUCHER_NUMBER_SERIES,
  isVoucherAccountItemType,
  isVoucherBillItemType,
  voucherBillTransactionType,
} from "./voucher.enums";
import {
  applyPagination,
  buildPaginatedResponse,
  normalizePagination,
} from "../common/pagination";

const SYSTEM_USER_ID = "00000000-0000-0000-0000-000000000000";
const REQUIRED_OPTIONS = [
  { code: "VOUCHER_ACCOUNT_TYPE", value: "CASH", label: "Cash", sortOrder: 1 },
  {
    code: "VOUCHER_ACCOUNT_TYPE",
    value: "BANK_CHEQUE",
    label: "Bank / Cheque",
    sortOrder: 2,
  },
  {
    code: "VOUCHER_ACCOUNT_TYPE",
    value: "PETTY_CASH",
    label: "Petty Cash",
    sortOrder: 3,
  },
  {
    code: "VOUCHER_ACCOUNT_TYPE",
    value: "CREDIT_CARD",
    label: "Credit Card",
    sortOrder: 4,
  },
  ...Object.values(VoucherItemTypeValue).map((value, index) => ({
    code: "VOUCHER_ITEM_TYPE" as const,
    value,
    label: VOUCHER_ITEM_TYPE_LABELS[value],
    sortOrder: index + 1,
  })),
] as const;

const normalize = (value: unknown) => String(value ?? "").trim();
const normalizeUpper = (value: unknown) =>
  normalize(value)
    .replace(/[\s-]+/g, "_")
    .toUpperCase();
const isInrCurrencyCode = (value: unknown) => normalizeUpper(value) === "INR";
const isIndividualToken = (value: unknown) =>
  normalizeUpper(value) === "INDIVIDUAL";
const normalizePan = (value: unknown) => normalize(value).toUpperCase();
const resolveClearanceFields = (dto: {
  bankDate?: string | null;
  isDishonored?: boolean | null;
  reversalNumber?: string | null;
}) => {
  const isDishonored = Boolean(dto.isDishonored);
  const bankDateRaw = normalize(dto.bankDate);
  const bankDate = bankDateRaw ? bankDateRaw.slice(0, 10) : null;
  const reversalNumber = isDishonored
    ? normalize(dto.reversalNumber) || null
    : null;
  if (isDishonored && !reversalNumber) {
    throw new BadRequestException(
      "Reversal number is required when dishonor is selected",
    );
  }
  return { bankDate, isDishonored, reversalNumber };
};
const toDateOnly = (value: unknown) => {
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return value.toISOString().slice(0, 10);
  }
  const raw = normalize(value);
  return raw ? raw.slice(0, 10) : null;
};
const isIndividualVoucherParty = (
  party: PartyProfile,
  entityType?: SelectOption | null,
) =>
  Boolean(party.isIndividual) ||
  isIndividualToken(entityType?.value) ||
  isIndividualToken(entityType?.label) ||
  isIndividualToken(party.entityType?.value) ||
  isIndividualToken(party.entityType?.label);
const resolveVoucherPan = (
  party: PartyProfile,
  entityType: SelectOption,
  dto: {
    panNumber?: string;
    panName?: string;
    panDob?: string;
  },
) => {
  if (!isIndividualVoucherParty(party, entityType)) {
    return {
      panNumber: party.panNo ?? null,
      panName: party.panName ?? null,
      panDob: toDateOnly(party.panDob),
    };
  }

  return {
    panNumber: normalizePan(dto.panNumber) || party.panNo || null,
    panName: normalize(dto.panName) || party.panName || null,
    panDob: toDateOnly(dto.panDob) || toDateOnly(party.panDob),
  };
};
const money = (cents: number) => (cents / 100).toFixed(2);
const cents = (value: unknown) => {
  const numeric = Number(value);
  if (!Number.isFinite(numeric))
    throw new BadRequestException("Amount is invalid");
  return Math.round(numeric * 100);
};

export interface VoucherSession {
  userId?: string | null;
  activeBranchId?: string | null;
  activeCounterId?: string | null;
  isAdmin?: boolean;
  isHo?: boolean;
  isHoStaff?: boolean;
}

type ResolvedAccountVoucherItem = {
  kind: "ACCOUNT";
  dto: CreateVoucherItemDto;
  type: SelectOption;
  account: AccountProfile;
  subledger: PartyProfile | null;
};

type ResolvedBillVoucherItem = {
  kind: "BILL";
  dto: CreateVoucherItemDto;
  type: SelectOption;
  direction: VoucherEntryDirection;
  subledger: PartyProfile | null;
  settledTransactionId: string;
};

type ResolvedVoucherItem = ResolvedAccountVoucherItem | ResolvedBillVoucherItem;

@Injectable()
export class VoucherService implements OnModuleInit {
  constructor(
    @InjectDataSource("database2") private readonly database2: DataSource,
    @InjectRepository(AccountingVoucher, "database2")
    private readonly voucherRepository: Repository<AccountingVoucher>,
    @InjectRepository(AccountingVoucherLog, "database2")
    private readonly voucherLogRepository: Repository<AccountingVoucherLog>,
    @InjectRepository(Transaction, "database2")
    private readonly transactionRepository: Repository<Transaction>,
    @InjectRepository(VoucherAdvanceApplication, "database2")
    private readonly applicationRepository: Repository<VoucherAdvanceApplication>,
    @InjectRepository(AccountProfile)
    private readonly accountRepository: Repository<AccountProfile>,
    @InjectRepository(PartyProfile)
    private readonly partyRepository: Repository<PartyProfile>,
    @InjectRepository(SelectOption)
    private readonly optionRepository: Repository<SelectOption>,
    @InjectRepository(Branch)
    private readonly branchRepository: Repository<Branch>,
    @InjectRepository(Counter)
    private readonly counterRepository: Repository<Counter>,
    @InjectRepository(BranchCounter)
    private readonly branchCounterRepository: Repository<BranchCounter>,
    @InjectRepository(User)
    private readonly userRepository: Repository<User>,
    private readonly additionalSettings: AdditionalSettingService,
    private readonly dayPolicy: DayEndStartProcessService,
    private readonly partyProfileService: PartyProfileService,
  ) {}

  async onModuleInit() {
    for (const definition of REQUIRED_OPTIONS) {
      const existing = await this.optionRepository.findOne({
        where: { code: definition.code, value: definition.value },
      });
      if (existing) continue;
      try {
        await this.optionRepository.save(
          this.optionRepository.create({
            ...definition,
            isActive: true,
            createdBy: SYSTEM_USER_ID,
            updatedBy: SYSTEM_USER_ID,
          }),
        );
      } catch (error: any) {
        if (error?.code !== "23505") throw error;
      }
    }
  }

  private getActor(session: VoucherSession) {
    const userId = normalize(session.userId);
    if (!userId) throw new BadRequestException("User session not found");
    return userId;
  }

  private async resolveActorName(actorId: string) {
    const user = await this.userRepository.findOne({
      where: { id: actorId },
      select: { id: true, name: true, email: true },
    });
    return normalize(user?.name) || normalize(user?.email) || null;
  }

  private async findDefaultActiveCounterIdForBranch(
    branchId: string,
  ): Promise<string | null> {
    const link = await this.branchCounterRepository
      .createQueryBuilder("link")
      .innerJoin("link.counter", "counter")
      .where("link.branchId = :branchId", { branchId })
      .andWhere("counter.isActive = true")
      .orderBy("counter.counterNo", "ASC")
      .addOrderBy("counter.name", "ASC")
      .select("link.counterId", "counterId")
      .getRawOne<{ counterId?: string }>();
    return normalize(link?.counterId) || null;
  }

  private async resolveWorkplace(
    dto: { branchId?: string; counterId?: string },
    session: VoucherSession,
  ) {
    const privileged = Boolean(
      session.isAdmin || session.isHo || session.isHoStaff,
    );
    const branchId = normalize(
      privileged
        ? dto.branchId || session.activeBranchId
        : session.activeBranchId,
    );
    const counterId = normalize(
      privileged
        ? dto.counterId || session.activeCounterId
        : session.activeCounterId,
    );
    if (!branchId || !counterId)
      throw new BadRequestException("Branch and counter are required");
    const [branch, counter] = await Promise.all([
      this.branchRepository.findOne({
        where: { id: branchId, isActive: true },
      }),
      this.counterRepository.findOne({
        where: { id: counterId, isActive: true },
      }),
    ]);
    if (!branch) throw new NotFoundException("Active branch not found");
    if (!counter) throw new NotFoundException("Active counter not found");
    await assertCounterBelongsToBranch(
      this.branchCounterRepository,
      branch.id,
      counter.id,
    );
    return { branch, counter };
  }

  private async option(id: string, code: string) {
    const option = await this.optionRepository.findOne({
      where: { id, isActive: true },
    });
    if (!option || normalizeUpper(option.code) !== normalizeUpper(code))
      throw new BadRequestException(`Invalid ${code} option`);
    return option;
  }

  private async accountCurrencyCode(accountId: string) {
    const rows = (await this.accountRepository.query(
      `SELECT c.currency_code AS "currencyCode"
       FROM account_profiles ap
       INNER JOIN currencies c ON c.id = ap.currency_id
       WHERE ap.id = $1
         AND ap.deleted_at IS NULL
         AND c.deleted_at IS NULL`,
      [accountId],
    )) as Array<{ currencyCode?: string }>;
    return rows[0]?.currencyCode ?? null;
  }

  private async account(
    id: string,
    usage?: VoucherType,
    role: "header" | "item" | "advance" = "item",
    options?: { requireInr?: boolean },
  ) {
    const account = await this.accountRepository.findOne({
      where: { id, active: true },
      relations: ["accountType"],
    });
    if (!account)
      throw new NotFoundException(`Active Account Profile ${id} not found`);
    const requireInr = options?.requireInr !== false;
    const currencyCode = await this.accountCurrencyCode(account.id);
    if (requireInr && !isInrCurrencyCode(currencyCode)) {
      if (role === "advance") {
        throw new BadRequestException(
          "ADVANCE_CONTROL_ACCOUNT additional setting must point to an INR Account Profile",
        );
      }
      throw new BadRequestException(
        `Voucher account ${account.accountCode} must use INR currency`,
      );
    }
    if (usage === VoucherType.RECEIPT && !account.receipt)
      throw new BadRequestException(
        "Item account is not enabled for Receipt vouchers",
      );
    if (usage === VoucherType.PAYMENT && !account.payment)
      throw new BadRequestException(
        "Item account is not enabled for Payment vouchers",
      );
    if (usage === VoucherType.JOURNAL && !account.journalVoucher)
      throw new BadRequestException(
        "Item account is not enabled for Journal vouchers",
      );
    return account;
  }

  private async party(id: string) {
    const party = await this.partyRepository.findOne({
      where: { id, active: true, status: WorkflowStatus.APPROVE },
      relations: ["group", "entityType"],
    });
    if (!party)
      throw new NotFoundException(
        `Active approved Party Profile ${id} not found`,
      );
    return party;
  }

  private async assertPartyVisible(
    party: PartyProfile,
    actorId: string,
    branchId: string,
    session: VoucherSession,
  ) {
    // Party must be assigned to the selected workplace branch for all users,
    // including Admin/HO/HO staff (list + save follow branch selection).
    void session;
    const result = await this.partyProfileService.findAll(
      {
        offset: 0,
        limit: 10,
        search: party.code,
        type: [party.type],
        branchIds: [branchId],
        activeOnly: true,
        status: WorkflowStatus.APPROVE,
      },
      actorId,
      branchId,
    );
    if (!result.data.some((item) => item.id === party.id))
      throw new ForbiddenException(
        "Party Profile is not visible in the selected workplace or profile permissions",
      );
  }

  private async snapshot(repository: Repository<any>, id: string) {
    const value = await loadEntitySnapshot(repository, id);
    if (!value) throw new NotFoundException(`Reference ${id} not found`);
    return value as TransactionReferenceSnapshotValue;
  }

  private payloadHash(type: VoucherType, dto: unknown) {
    return createHash("sha256")
      .update(JSON.stringify({ type, dto }))
      .digest("hex");
  }

  private async findIdempotent(key: string, hash: string) {
    const existing = await this.voucherRepository.findOne({
      where: { idempotencyKey: key },
      relations: ["items"],
    });
    if (!existing) return null;
    if (existing.payloadHash !== hash)
      throw new ConflictException(
        "Idempotency key was already used with a different payload",
      );
    return existing;
  }

  private async resolveAdvanceAccount() {
    const id = normalize(
      await this.additionalSettings.getSettingTextValue(
        "TRANSACTION_ACCOUNTING",
        "ADVANCE_CONTROL_ACCOUNT",
      ),
    );
    if (!id)
      throw new BadRequestException(
        "Missing ADVANCE_CONTROL_ACCOUNT additional setting",
      );
    return this.account(id, undefined, "advance");
  }

  private async resolveBillControlAccount(itemTypeValue: string) {
    const billType = voucherBillTransactionType(itemTypeValue);
    const settingCode =
      billType === "PURCHASE"
        ? "PURCHASE_CONTROL_ACCOUNT"
        : "SALE_CONTROL_ACCOUNT";
    const id = normalize(
      await this.additionalSettings.getSettingTextValue(
        "TRANSACTION_ACCOUNTING",
        settingCode,
      ),
    );
    if (!id)
      throw new BadRequestException(
        `Missing ${settingCode} additional setting`,
      );
    // Control accounts are system settings, not user-picked voucher ledgers —
    // only require active INR (skip receipt/payment/journal enablement flags).
    return this.account(id, undefined, "item");
  }

  private async resolveHandlingFeeAccount() {
    const id = normalize(
      await this.additionalSettings.getSettingTextValue(
        "TRANSACTION_ACCOUNTING",
        "HANDLING_CHARGE_ACCOUNT",
      ),
    );
    if (!id)
      throw new BadRequestException(
        "Missing HANDLING_CHARGE_ACCOUNT additional setting",
      );
    return this.account(id, undefined, "item");
  }

  private accountLedgerTokens(account: AccountProfile) {
    return new Set(
      [account.accountType?.value, account.accountType?.label]
        .map(normalizeUpper)
        .filter(Boolean),
    );
  }

  private isBankLedgerAccount(account: AccountProfile) {
    return this.accountLedgerTokens(account).has("BANK_LEDGER");
  }

  private isCashOrBankLedgerAccount(account: AccountProfile) {
    const tokens = this.accountLedgerTokens(account);
    return tokens.has("BANK_LEDGER") || tokens.has("CASH_LEDGER");
  }

  private async resolveBankChequeAccountTypeOption() {
    const option = await this.optionRepository.findOne({
      where: {
        code: "VOUCHER_ACCOUNT_TYPE",
        value: VoucherAccountMode.BANK_CHEQUE,
        isActive: true,
      },
    });
    if (!option)
      throw new BadRequestException(
        "Missing active VOUCHER_ACCOUNT_TYPE Bank / Cheque option",
      );
    return option;
  }

  private billOutstandingCents(transaction: Transaction) {
    return (
      cents(transaction.finalAmount) -
      cents(transaction.byCash ?? 0) -
      cents(transaction.byCheque ?? 0) -
      cents(transaction.byCard ?? 0) -
      cents(transaction.byTransfer ?? 0) -
      cents(transaction.byOther ?? 0)
    );
  }

  private validateSettledBillTransaction(
    transaction: Transaction,
    itemTypeValue: string,
    partyProfileId: string,
    branchId: string,
    voucherDate: string,
    amountCents: number,
  ) {
    if (transaction.status !== TransactionStatus.APPROVED)
      throw new BadRequestException("Settled transaction must be approved");
    if (!transaction.isLatest)
      throw new BadRequestException(
        "Settled transaction must be the latest revision",
      );
    if (normalizeUpper(transaction.slug) !== normalizeUpper(itemTypeValue))
      throw new BadRequestException(
        "Settled transaction does not match item type",
      );
    if (transaction.partyProfileId !== partyProfileId)
      throw new BadRequestException(
        "Settled transaction party does not match voucher party",
      );
    if (transaction.branchId !== branchId)
      throw new BadRequestException(
        "Settled transaction branch does not match voucher branch",
      );
    if (
      (toDateOnly(transaction.transactionDate) ?? "") >
      (toDateOnly(voucherDate) ?? "")
    )
      throw new BadRequestException(
        "Settled transaction date cannot be after voucher date",
      );
    const outstanding = this.billOutstandingCents(transaction);
    if (outstanding <= 0)
      throw new BadRequestException(
        "Settled transaction has no outstanding balance",
      );
    if (amountCents !== outstanding)
      throw new BadRequestException(
        "Bill settlement amount must equal the transaction outstanding balance",
      );
  }

  private bumpBillSettlement(
    transaction: Transaction,
    amountCents: number,
    accountMode: VoucherAccountMode | "BY_OTHER",
    actorId: string,
  ) {
    if (accountMode === "BY_OTHER") {
      transaction.byOther = money(
        cents(transaction.byOther ?? 0) + amountCents,
      );
    } else if (
      accountMode === VoucherAccountMode.CASH ||
      accountMode === VoucherAccountMode.PETTY_CASH
    ) {
      transaction.byCash = money(
        cents(transaction.byCash ?? 0) + amountCents,
      );
    } else if (
      accountMode === VoucherAccountMode.BANK_CHEQUE ||
      accountMode === VoucherAccountMode.CREDIT_CARD
    ) {
      transaction.byCheque = money(
        cents(transaction.byCheque ?? 0) + amountCents,
      );
    } else {
      throw new BadRequestException(
        "Unsupported voucher account mode for bill settlement",
      );
    }
    transaction.updatedBy = actorId;
  }

  private calculateAdviceTotals(items: CreateVoucherItemDto[]) {
    let debit = 0;
    let credit = 0;
    for (const row of items) {
      const amount = cents(row.amount);
      if (amount <= 0)
        throw new BadRequestException(
          "Voucher item amount must be greater than zero",
        );
      if (row.direction === VoucherEntryDirection.DEBIT) debit += amount;
      else credit += amount;
    }
    const net = Math.abs(debit - credit);
    const headerDirection =
      credit > debit
        ? VoucherEntryDirection.DEBIT
        : debit > credit
          ? VoucherEntryDirection.CREDIT
          : null;
    return {
      totalDebit: money(debit),
      totalCredit: money(credit),
      finalAmount: money(net),
      headerDirection,
    };
  }

  private async resolveBranchControlAccount() {
    const accountId = await this.additionalSettings.getSettingTextValue(
      "TRANSACTION_ACCOUNTING",
      "BRANCH_CONTROL_ACCOUNT",
    );
    if (!accountId)
      throw new BadRequestException(
        "BRANCH_CONTROL_ACCOUNT additional setting is required",
      );
    return this.account(accountId, undefined, "header");
  }

  private oppositeDirection(direction: VoucherEntryDirection) {
    return direction === VoucherEntryDirection.DEBIT
      ? VoucherEntryDirection.CREDIT
      : VoucherEntryDirection.DEBIT;
  }

  private calculate(type: VoucherType, items: CreateVoucherItemDto[]) {
    let debit = 0;
    let credit = 0;
    for (const row of items) {
      const amount = cents(row.amount);
      if (amount <= 0)
        throw new BadRequestException(
          "Voucher item amount must be greater than zero",
        );
      if (row.direction === VoucherEntryDirection.DEBIT) debit += amount;
      else credit += amount;
    }
    if (type === VoucherType.RECEIPT && credit - debit <= 0)
      throw new BadRequestException(
        "Receipt final amount must be greater than zero",
      );
    if (type === VoucherType.PAYMENT && debit - credit <= 0)
      throw new BadRequestException(
        "Payment final amount must be greater than zero",
      );
    if (
      type === VoucherType.JOURNAL &&
      (debit <= 0 || credit <= 0 || debit !== credit)
    )
      throw new BadRequestException(
        "Journal voucher debit and credit totals must be positive and equal",
      );
    if (
      type === VoucherType.DEPOSIT_WITHDRAWAL &&
      (debit <= 0 || credit <= 0 || debit !== credit)
    )
      throw new BadRequestException(
        "Deposit / Withdrawal debit and credit totals must be positive and equal",
      );
    return {
      totalDebit: money(debit),
      totalCredit: money(credit),
      finalAmount: money(
        type === VoucherType.RECEIPT
          ? credit - debit
          : type === VoucherType.PAYMENT
            ? debit - credit
            : 0,
      ),
    };
  }

  private async createDepositWithdrawal(
    dto: CreateDepositWithdrawalVoucherDto,
    session: VoucherSession,
  ) {
    const type = VoucherType.DEPOSIT_WITHDRAWAL;
    const actorId = this.getActor(session);
    const narration = normalize(dto.narration);
    if (!narration) throw new BadRequestException("Narration is required");
    const chequeNumber = normalize(dto.chequeNumber);
    const chequeDate = normalize(dto.chequeDate).slice(0, 10);
    if (!chequeNumber || !chequeDate)
      throw new BadRequestException("Cheque Number and Cheque Date are required");
    if (dto.items.length !== 2 && dto.items.length !== 3)
      throw new BadRequestException(
        "Deposit / Withdrawal requires 2 lines, or 3 when handling fee is included",
      );

    const hash = this.payloadHash(type, dto);
    const repeated = await this.findIdempotent(dto.idempotencyKey, hash);
    if (repeated) return repeated;

    const workplace = await this.resolveWorkplace(dto, session);
    await this.dayPolicy.assertTransactionDateAllowed(
      workplace.branch.id,
      actorId,
      dto.transactionDate,
      workplace.counter.id,
    );

    const [branchSnapshot, counterSnapshot, remark, accountType] =
      await Promise.all([
        this.snapshot(this.branchRepository, workplace.branch.id),
        this.snapshot(this.counterRepository, workplace.counter.id),
        dto.remarkOptionId
          ? this.option(dto.remarkOptionId, "VOUCHER_REMARK")
          : Promise.resolve(null),
        this.resolveBankChequeAccountTypeOption(),
      ]);

    const depositedDto = dto.items[0];
    const withdrawalDto = dto.items[1];
    const feeDto = dto.items[2] ?? null;

    const depositedType = await this.option(
      depositedDto.itemTypeOptionId,
      "VOUCHER_ITEM_TYPE",
    );
    const withdrawalType = await this.option(
      withdrawalDto.itemTypeOptionId,
      "VOUCHER_ITEM_TYPE",
    );
    if (
      !isVoucherAccountItemType(depositedType.value) ||
      !isVoucherAccountItemType(withdrawalType.value)
    )
      throw new BadRequestException(
        "Deposit / Withdrawal lines must use Account item type",
      );
    if (depositedDto.direction !== VoucherEntryDirection.DEBIT)
      throw new BadRequestException("Deposited in must be Debit");
    if (withdrawalDto.direction !== VoucherEntryDirection.CREDIT)
      throw new BadRequestException("Withdrawal from must be Credit");
    if (normalize(depositedDto.settledTransactionId) || normalize(withdrawalDto.settledTransactionId))
      throw new BadRequestException(
        "Deposit / Withdrawal lines cannot settle a transaction",
      );
    if (depositedDto.subledgerPartyProfileId || withdrawalDto.subledgerPartyProfileId)
      throw new BadRequestException(
        "Deposit / Withdrawal lines do not support sub ledger",
      );

    const depositedAccountId = normalize(depositedDto.accountId);
    const withdrawalAccountId = normalize(withdrawalDto.accountId);
    if (!depositedAccountId || !withdrawalAccountId)
      throw new BadRequestException(
        "Deposited in and Withdrawal from require accountId",
      );
    if (depositedAccountId === withdrawalAccountId)
      throw new BadRequestException(
        "Deposited in and Withdrawal from must use different accounts",
      );

    const [depositedAccount, withdrawalAccount] = await Promise.all([
      this.account(depositedAccountId, type, "item"),
      this.account(withdrawalAccountId, type, "item"),
    ]);
    if (
      !this.isCashOrBankLedgerAccount(depositedAccount) ||
      !this.isCashOrBankLedgerAccount(withdrawalAccount)
    )
      throw new BadRequestException(
        "Deposited in and Withdrawal from must be Cash Ledger or Bank Ledger accounts",
      );
    const depositedIsBank = this.isBankLedgerAccount(depositedAccount);
    const withdrawalIsBank = this.isBankLedgerAccount(withdrawalAccount);
    if (!depositedIsBank && !withdrawalIsBank)
      throw new BadRequestException(
        "At least one of Deposited in or Withdrawal from must be a Bank Ledger account",
      );

    const depositedCents = cents(depositedDto.amount);
    const withdrawalCents = cents(withdrawalDto.amount);
    if (depositedCents <= 0 || withdrawalCents <= 0)
      throw new BadRequestException(
        "Deposited in and Withdrawal from amounts must be greater than zero",
      );

    let feeAccount: AccountProfile | null = null;
    let feeType: SelectOption | null = null;
    let feeCents = 0;
    if (feeDto) {
      feeCents = cents(feeDto.amount);
      if (feeCents <= 0)
        throw new BadRequestException(
          "Handling fee amount must be greater than zero when fee line is sent",
        );
      feeType = await this.option(feeDto.itemTypeOptionId, "VOUCHER_ITEM_TYPE");
      if (!isVoucherAccountItemType(feeType.value))
        throw new BadRequestException(
          "Handling fee line must use Account item type",
        );
      if (feeDto.direction !== VoucherEntryDirection.DEBIT)
        throw new BadRequestException("Handling fee must be Debit");
      if (normalize(feeDto.settledTransactionId))
        throw new BadRequestException(
          "Handling fee line cannot settle a transaction",
        );
      if (feeDto.subledgerPartyProfileId)
        throw new BadRequestException(
          "Handling fee line does not support sub ledger",
        );
      if (normalize(feeDto.accountId))
        throw new BadRequestException(
          "Handling fee account is resolved from additional settings",
        );
      feeAccount = await this.resolveHandlingFeeAccount();
    }

    if (depositedCents + feeCents !== withdrawalCents)
      throw new BadRequestException(
        feeCents > 0
          ? "Withdrawal from must equal Deposited in plus Handling fee"
          : "Withdrawal from must equal Deposited in when handling fee is omitted",
      );

    const resolvedItems: ResolvedAccountVoucherItem[] = [
      {
        kind: "ACCOUNT",
        dto: depositedDto,
        type: depositedType,
        account: depositedAccount,
        subledger: null,
      },
      {
        kind: "ACCOUNT",
        dto: withdrawalDto,
        type: withdrawalType,
        account: withdrawalAccount,
        subledger: null,
      },
    ];
    if (feeDto && feeAccount && feeType) {
      resolvedItems.push({
        kind: "ACCOUNT",
        dto: {
          ...feeDto,
          accountId: feeAccount.id,
          direction: VoucherEntryDirection.DEBIT,
        },
        type: feeType,
        account: feeAccount,
        subledger: null,
      });
    }

    const totals = this.calculate(
      type,
      resolvedItems.map((row) => row.dto),
    );
    const headerAccount = depositedIsBank
      ? depositedAccount
      : withdrawalAccount;
    const accountMode = VoucherAccountMode.BANK_CHEQUE;

    const number = await this.additionalSettings.reserveTransactionNumber(
      VOUCHER_NUMBER_SERIES[type],
      workplace.branch.code,
      new Date(),
    );

    return this.database2
      .transaction(async (manager) => {
        const voucherRepo = manager.getRepository(AccountingVoucher);
        const itemRepo = manager.getRepository(AccountingVoucherItem);
        const voucher = await voucherRepo.save(
          voucherRepo.create({
            voucherType: type,
            number,
            idempotencyKey: dto.idempotencyKey,
            payloadHash: hash,
            transactionDate: dto.transactionDate.slice(0, 10),
            branchId: workplace.branch.id,
            branchSnapshot,
            counterId: workplace.counter.id,
            counterSnapshot,
            accountTypeOptionId: accountType.id,
            accountTypeSnapshot: await this.snapshot(
              this.optionRepository,
              accountType.id,
            ),
            accountMode,
            headerAccountId: headerAccount.id,
            headerAccountSnapshot: await this.snapshot(
              this.accountRepository,
              headerAccount.id,
            ),
            entityTypeOptionId: null,
            entityTypeSnapshot: null,
            partyProfileId: null,
            partyProfileSnapshot: null,
            panNumber: null,
            panName: null,
            panDob: null,
            chequeNumber,
            normalizedChequeNumber: normalizeUpper(chequeNumber),
            chequeDate,
            chequeBranch: null,
            drawnOn: null,
            ...resolveClearanceFields(dto),
            remarkOptionId: remark?.id ?? null,
            remarkSnapshot: remark
              ? await this.snapshot(this.optionRepository, remark.id)
              : null,
            narration,
            ...totals,
            advanceControlAccountId: null,
            advanceControlAccountSnapshot: null,
            createdBy: actorId,
            updatedBy: actorId,
          }),
        );
        for (let index = 0; index < resolvedItems.length; index++) {
          const row = resolvedItems[index];
          await itemRepo.save(
            itemRepo.create({
              voucherId: voucher.id,
              voucher,
              lineNo: index + 1,
              itemTypeOptionId: row.type.id,
              itemTypeSnapshot: await this.snapshot(
                this.optionRepository,
                row.type.id,
              ),
              subledgerPartyProfileId: null,
              subledgerPartyProfileSnapshot: null,
              accountId: row.account.id,
              accountSnapshot: await this.snapshot(
                this.accountRepository,
                row.account.id,
              ),
              direction: row.dto.direction,
              amount: money(cents(row.dto.amount)),
              settledTransactionId: null,
              settledTransactionSnapshot: null,
              createdBy: actorId,
              updatedBy: actorId,
            }),
          );
        }
        return voucherRepo.findOneOrFail({
          where: { id: voucher.id },
          relations: ["items"],
        });
      })
      .catch(async (error) => {
        if (
          error?.code === "23505" &&
          String(error?.constraint ?? "").includes("idempotency")
        ) {
          const existing = await this.findIdempotent(dto.idempotencyKey, hash);
          if (existing) return existing;
        }
        if (
          error?.code === "23505" &&
          String(error?.constraint ?? "").includes("cheque")
        )
          throw new ConflictException(
            "Cheque Number already exists for this voucher type and account",
          );
        throw error;
      });
  }

  async createAdvice(dto: CreateAdviceVoucherDto, session: VoucherSession) {
    const type = VoucherType.ADVICE;
    const actorId = this.getActor(session);
    const narration = normalize(dto.narration);
    if (!narration) throw new BadRequestException("Narration is required");
    const hash = this.payloadHash(type, dto);
    const repeated = await this.findIdempotent(dto.idempotencyKey, hash);
    if (repeated) return repeated;

    const workplace = await this.resolveWorkplace(dto, session);
    await this.dayPolicy.assertTransactionDateAllowed(
      workplace.branch.id,
      actorId,
      dto.transactionDate,
      workplace.counter.id,
    );

    const destinationBranchId = normalize(dto.destinationBranchId);
    if (!destinationBranchId)
      throw new BadRequestException("Destination branch is required");
    if (destinationBranchId === workplace.branch.id)
      throw new BadRequestException(
        "Destination branch must be different from the source branch",
      );
    const destinationBranch = await this.branchRepository.findOne({
      where: { id: destinationBranchId, isActive: true },
    });
    if (!destinationBranch)
      throw new NotFoundException("Destination branch not found or inactive");

    const [branchSnapshot, counterSnapshot, remark, entityType, party, headerAccount] =
      await Promise.all([
        this.snapshot(this.branchRepository, workplace.branch.id),
        this.snapshot(this.counterRepository, workplace.counter.id),
        dto.remarkOptionId
          ? this.option(dto.remarkOptionId, "VOUCHER_REMARK")
          : Promise.resolve(null),
        this.option(dto.entityTypeOptionId, "ENTITYTYPE"),
        this.party(dto.partyProfileId),
        this.resolveBranchControlAccount(),
      ]);
    if (party.entityType?.id !== entityType.id)
      throw new BadRequestException(
        "Party Profile does not match selected Entity Type",
      );
    await this.assertPartyVisible(party, actorId, workplace.branch.id, session);
    const destinationBranchSnapshot = await this.snapshot(
      this.branchRepository,
      destinationBranch.id,
    );

    const resolvedItems = [] as ResolvedVoucherItem[];
    const settledTransactionIds = new Set<string>();
    for (const item of dto.items) {
      const itemType = await this.option(item.itemTypeOptionId, "VOUCHER_ITEM_TYPE");
      const itemTypeValue = normalizeUpper(itemType.value);
      const isAccountLine = isVoucherAccountItemType(itemTypeValue);
      const isBillLine = isVoucherBillItemType(itemTypeValue);
      if (!isAccountLine && !isBillLine)
        throw new BadRequestException("Unsupported voucher item type");

      if (isAccountLine) {
        const accountId = normalize(item.accountId);
        if (!accountId)
          throw new BadRequestException("Account item lines require accountId");
        if (normalize(item.settledTransactionId))
          throw new BadRequestException(
            "Account item lines cannot settle a transaction",
          );
        const [itemAccount, subledger] = await Promise.all([
          this.account(accountId, undefined, "item"),
          item.subledgerPartyProfileId
            ? this.party(item.subledgerPartyProfileId)
            : Promise.resolve(null),
        ]);
        if (!subledger)
          throw new BadRequestException(
            "Sub Ledger is required for Advice voucher account items",
          );
        if (party.group?.id) {
          if (
            subledger.group?.id !== party.group.id ||
            subledger.entityType?.id !== party.entityType?.id
          )
            throw new BadRequestException(
              "Sub Ledger must match the header Party Group and Entity Type",
            );
        } else if (subledger.id !== party.id)
          throw new BadRequestException(
            "Without a Party Group, the header Party must be used as Sub Ledger",
          );
        await this.assertPartyVisible(subledger, actorId, workplace.branch.id, session);
        resolvedItems.push({
          kind: "ACCOUNT",
          dto: item,
          type: itemType,
          account: itemAccount,
          subledger,
        });
        continue;
      }

      const settledTransactionId = normalize(item.settledTransactionId);
      if (!settledTransactionId)
        throw new BadRequestException(
          "Bill item lines require settledTransactionId",
        );
      if (normalize(item.accountId))
        throw new BadRequestException(
          "Bill item lines must not specify accountId",
        );
      if (settledTransactionIds.has(settledTransactionId))
        throw new BadRequestException(
          "The same transaction cannot be settled twice in one voucher",
        );
      settledTransactionIds.add(settledTransactionId);

      const billType = voucherBillTransactionType(itemTypeValue);
      const expectedDirection =
        billType === "SALE"
          ? VoucherEntryDirection.CREDIT
          : VoucherEntryDirection.DEBIT;
      if (item.direction !== expectedDirection)
        throw new BadRequestException(
          "Bill item direction does not match the selected profile",
        );
      if (
        item.subledgerPartyProfileId &&
        item.subledgerPartyProfileId !== party.id
      )
        throw new BadRequestException(
          "Bill item subledger must match the header party",
        );
      await this.assertPartyVisible(party, actorId, workplace.branch.id, session);
      resolvedItems.push({
        kind: "BILL",
        dto: { ...item, direction: expectedDirection },
        type: itemType,
        direction: expectedDirection,
        subledger: party,
        settledTransactionId,
      });
    }

    const totals = this.calculateAdviceTotals(
      resolvedItems.map((row) => row.dto),
    );
    const number = await this.additionalSettings.reserveTransactionNumber(
      VOUCHER_NUMBER_SERIES[type],
      workplace.branch.code,
      new Date(),
    );

    return this.database2
      .transaction(async (manager) => {
        const voucherRepo = manager.getRepository(AccountingVoucher);
        const itemRepo = manager.getRepository(AccountingVoucherItem);
        const voucher = await voucherRepo.save(
          voucherRepo.create({
            voucherType: type,
            number,
            idempotencyKey: dto.idempotencyKey,
            payloadHash: hash,
            transactionDate: dto.transactionDate.slice(0, 10),
            branchId: workplace.branch.id,
            branchSnapshot,
            counterId: workplace.counter.id,
            counterSnapshot,
            accountTypeOptionId: null,
            accountTypeSnapshot: null,
            accountMode: null,
            headerAccountId: headerAccount.id,
            headerAccountSnapshot: await this.snapshot(
              this.accountRepository,
              headerAccount.id,
            ),
            entityTypeOptionId: entityType.id,
            entityTypeSnapshot: await this.snapshot(
              this.optionRepository,
              entityType.id,
            ),
            partyProfileId: party.id,
            partyProfileSnapshot: await this.snapshot(
              this.partyRepository,
              party.id,
            ),
            ...resolveVoucherPan(party, entityType, dto),
            chequeNumber: null,
            normalizedChequeNumber: null,
            chequeDate: null,
            chequeBranch: null,
            drawnOn: null,
            paymentMethod: null,
            remarkOptionId: remark?.id ?? null,
            remarkSnapshot: remark
              ? await this.snapshot(this.optionRepository, remark.id)
              : null,
            narration,
            totalDebit: totals.totalDebit,
            totalCredit: totals.totalCredit,
            finalAmount: totals.finalAmount,
            headerDirection: totals.headerDirection,
            sourceBranchId: workplace.branch.id,
            sourceBranchSnapshot: branchSnapshot,
            destinationBranchId: destinationBranch.id,
            destinationBranchSnapshot,
            adviceRole: VoucherAdviceRole.ISSUER,
            adviceStatus: VoucherAdviceStatus.PENDING_HONOUR,
            pairedVoucherId: null,
            advanceControlAccountId: null,
            advanceControlAccountSnapshot: null,
            createdBy: actorId,
            updatedBy: actorId,
          }),
        );

        const billSettlements: Array<{
          transaction: Transaction;
          amountCents: number;
        }> = [];

        for (let index = 0; index < resolvedItems.length; index++) {
          const row = resolvedItems[index];
          if (row.kind === "ACCOUNT") {
            await itemRepo.save(
              itemRepo.create({
                voucherId: voucher.id,
                voucher,
                lineNo: index + 1,
                itemTypeOptionId: row.type.id,
                itemTypeSnapshot: await this.snapshot(
                  this.optionRepository,
                  row.type.id,
                ),
                subledgerPartyProfileId: row.subledger?.id ?? null,
                subledgerPartyProfileSnapshot: row.subledger
                  ? await this.snapshot(this.partyRepository, row.subledger.id)
                  : null,
                accountId: row.account.id,
                accountSnapshot: await this.snapshot(
                  this.accountRepository,
                  row.account.id,
                ),
                direction: row.dto.direction,
                amount: money(cents(row.dto.amount)),
                settledTransactionId: null,
                settledTransactionSnapshot: null,
                createdBy: actorId,
                updatedBy: actorId,
              }),
            );
            continue;
          }

          const amountCents = cents(row.dto.amount);
          const settledTransaction = await manager
            .getRepository(Transaction)
            .createQueryBuilder("tx")
            .setLock("pessimistic_write")
            .where("tx.id = :id", { id: row.settledTransactionId })
            .getOne();
          if (!settledTransaction)
            throw new NotFoundException(
              `Settled transaction ${row.settledTransactionId} not found`,
            );
          this.validateSettledBillTransaction(
            settledTransaction,
            row.type.value,
            party.id,
            workplace.branch.id,
            dto.transactionDate.slice(0, 10),
            amountCents,
          );
          const controlAccount = await this.resolveBillControlAccount(
            row.type.value,
          );
          await itemRepo.save(
            itemRepo.create({
              voucherId: voucher.id,
              voucher,
              lineNo: index + 1,
              itemTypeOptionId: row.type.id,
              itemTypeSnapshot: await this.snapshot(
                this.optionRepository,
                row.type.id,
              ),
              subledgerPartyProfileId: row.subledger?.id ?? null,
              subledgerPartyProfileSnapshot: row.subledger
                ? await this.snapshot(this.partyRepository, row.subledger.id)
                : null,
              accountId: controlAccount.id,
              accountSnapshot: await this.snapshot(
                this.accountRepository,
                controlAccount.id,
              ),
              direction: row.direction,
              amount: money(amountCents),
              settledTransactionId: settledTransaction.id,
              settledTransactionSnapshot: await this.snapshot(
                this.transactionRepository,
                settledTransaction.id,
              ),
              createdBy: actorId,
              updatedBy: actorId,
            }),
          );
          billSettlements.push({ transaction: settledTransaction, amountCents });
        }

        if (billSettlements.length) {
          const txRepo = manager.getRepository(Transaction);
          for (const settlement of billSettlements) {
            this.bumpBillSettlement(
              settlement.transaction,
              settlement.amountCents,
              "BY_OTHER",
              actorId,
            );
            await txRepo.save(settlement.transaction);
          }
        }

        return voucherRepo.findOneOrFail({
          where: { id: voucher.id },
          relations: ["items"],
        });
      })
      .catch(async (error) => {
        if (
          error?.code === "23505" &&
          String(error?.constraint ?? "").includes("idempotency")
        ) {
          const existing = await this.findIdempotent(dto.idempotencyKey, hash);
          if (existing) return existing;
        }
        throw error;
      });
  }

  async honourAdvice(
    sourceVoucherId: string,
    dto: HonourAdviceVoucherDto,
    session: VoucherSession,
  ) {
    const actorId = this.getActor(session);
    const source = await this.voucherRepository.findOne({
      where: { id: sourceVoucherId, voucherType: VoucherType.ADVICE },
      relations: ["items"],
    });
    if (!source) throw new NotFoundException("Advice voucher not found");
    if (source.adviceRole !== VoucherAdviceRole.ISSUER)
      throw new BadRequestException("Only issuer advice vouchers can be honoured");
    if (source.adviceStatus !== VoucherAdviceStatus.PENDING_HONOUR)
      throw new BadRequestException("Advice voucher is not pending honour");
    if (!source.destinationBranchId)
      throw new BadRequestException("Advice voucher is missing destination branch");

    const privileged = Boolean(
      session.isAdmin || session.isHo || session.isHoStaff,
    );
    if (!privileged && session.activeBranchId !== source.destinationBranchId)
      throw new ForbiddenException(
        "Advice honour is only allowed from the destination branch",
      );

    const destinationBranchId = source.destinationBranchId;
    const preferredCounterId = normalize(
      dto.counterId ||
        (session.activeBranchId === destinationBranchId
          ? session.activeCounterId
          : null) ||
        (privileged ? session.activeCounterId : null),
    );
    let honourCounterId = preferredCounterId;
    if (honourCounterId) {
      try {
        await assertCounterBelongsToBranch(
          this.branchCounterRepository,
          destinationBranchId,
          honourCounterId,
        );
      } catch {
        honourCounterId = null;
      }
    }
    if (!honourCounterId && privileged) {
      honourCounterId =
        await this.findDefaultActiveCounterIdForBranch(destinationBranchId);
    }
    if (!honourCounterId)
      throw new BadRequestException(
        privileged
          ? "No active counter is linked to the destination branch"
          : "Branch and counter are required",
      );

    const workplace = await this.resolveWorkplace(
      {
        branchId: destinationBranchId,
        counterId: honourCounterId,
      },
      {
        ...session,
        // Force dto workplace resolution for honour even when session workplace is empty.
        isAdmin: privileged || session.isAdmin,
      },
    );
    if (workplace.branch.id !== destinationBranchId)
      throw new ForbiddenException(
        "Advice honour workplace must be the destination branch",
      );

    // Honour is a destination-branch punch. Use that branch's allowed business
    // date (not the issuer voucher date), otherwise older advice cannot be
    // honoured after destination has moved to a later open day / PENDING_EOD.
    const { allowedDate: honourTransactionDate } =
      await this.dayPolicy.assertTransactionDateAllowed(
        workplace.branch.id,
        actorId,
        undefined,
        workplace.counter.id,
      );

    const [
      branchSnapshot,
      counterSnapshot,
      sourceBranchSnapshot,
      headerAccount,
    ] = await Promise.all([
      this.snapshot(this.branchRepository, workplace.branch.id),
      this.snapshot(this.counterRepository, workplace.counter.id),
      this.snapshot(this.branchRepository, source.branchId),
      this.resolveBranchControlAccount(),
    ]);

    const honourHeaderDirection = source.headerDirection
      ? this.oppositeDirection(source.headerDirection)
      : null;
    const sortedItems = [...(source.items ?? [])].sort(
      (left, right) => left.lineNo - right.lineNo,
    );

    const number = await this.additionalSettings.reserveTransactionNumber(
      VOUCHER_NUMBER_SERIES[VoucherType.ADVICE],
      workplace.branch.code,
      new Date(),
    );

    return this.database2.transaction(async (manager) => {
      const voucherRepo = manager.getRepository(AccountingVoucher);
      const itemRepo = manager.getRepository(AccountingVoucherItem);
      const txRepo = manager.getRepository(Transaction);

      const lockedSource = await voucherRepo
        .createQueryBuilder("voucher")
        .setLock("pessimistic_write")
        .where("voucher.id = :id", { id: source.id })
        .getOne();
      if (
        !lockedSource ||
        lockedSource.adviceStatus !== VoucherAdviceStatus.PENDING_HONOUR
      )
        throw new BadRequestException("Advice voucher is not pending honour");

      const honourVoucher = await voucherRepo.save(
        voucherRepo.create({
          voucherType: VoucherType.ADVICE,
          number,
          idempotencyKey: `honour:${source.id}`,
          payloadHash: `honour:${source.id}:${source.payloadHash}`,
          transactionDate: honourTransactionDate,
          branchId: workplace.branch.id,
          branchSnapshot,
          counterId: workplace.counter.id,
          counterSnapshot,
          accountTypeOptionId: null,
          accountTypeSnapshot: null,
          accountMode: null,
          headerAccountId: headerAccount.id,
          headerAccountSnapshot: await this.snapshot(
            this.accountRepository,
            headerAccount.id,
          ),
          entityTypeOptionId: source.entityTypeOptionId,
          entityTypeSnapshot: source.entityTypeSnapshot,
          partyProfileId: source.partyProfileId,
          partyProfileSnapshot: source.partyProfileSnapshot,
          panNumber: source.panNumber,
          panName: source.panName,
          panDob: source.panDob,
          chequeNumber: null,
          normalizedChequeNumber: null,
          chequeDate: null,
          chequeBranch: null,
          drawnOn: null,
          paymentMethod: null,
          remarkOptionId: source.remarkOptionId,
          remarkSnapshot: source.remarkSnapshot,
          narration: source.narration,
          totalDebit: source.totalCredit,
          totalCredit: source.totalDebit,
          finalAmount: source.finalAmount,
          headerDirection: honourHeaderDirection,
          sourceBranchId: source.branchId,
          sourceBranchSnapshot,
          destinationBranchId: source.destinationBranchId,
          destinationBranchSnapshot: source.destinationBranchSnapshot,
          adviceRole: VoucherAdviceRole.HONOUR,
          adviceStatus: VoucherAdviceStatus.HONOURED,
          pairedVoucherId: source.id,
          advanceControlAccountId: null,
          advanceControlAccountSnapshot: null,
          createdBy: actorId,
          updatedBy: actorId,
        }),
      );

      for (let index = 0; index < sortedItems.length; index++) {
        const sourceItem = sortedItems[index];
        let settledTransactionId: string | null = null;
        let settledTransactionSnapshot: TransactionReferenceSnapshotValue =
          null;

        if (sourceItem.settledTransactionId) {
          const original = await txRepo.findOne({
            where: { id: sourceItem.settledTransactionId },
          });
          if (!original)
            throw new NotFoundException(
              `Original settled transaction ${sourceItem.settledTransactionId} not found`,
            );

          const amount = money(cents(sourceItem.amount));
          const seriesCode = normalize(original.slug);
          if (!seriesCode)
            throw new BadRequestException(
              "Original transaction is missing number series slug",
            );
          const branchCode = String(
            (workplace.branch as Branch).code ??
              (branchSnapshot as { code?: string })?.code ??
              "",
          ).trim();
          if (!branchCode)
            throw new BadRequestException(
              "Destination branch code is required to generate transaction number",
            );

          const txnNumber =
            await this.additionalSettings.reserveTransactionNumber(
              seriesCode,
              branchCode,
              new Date(honourTransactionDate),
            );

          const clone = await txRepo.save(
            txRepo.create({
              rootTransactionId: null,
              revisionNo: 1,
              number: txnNumber,
              slug: original.slug,
              transactionDate: honourTransactionDate,
              branchId: workplace.branch.id,
              branchSnapshot,
              counterId: workplace.counter.id,
              counterSnapshot,
              companyId: original.companyId,
              companySnapshot: original.companySnapshot,
              sacCode: original.sacCode,
              partyProfileId: original.partyProfileId,
              partyProfileSnapshot: original.partyProfileSnapshot,
              purposeId: null,
              transactionPartyProfileType: original.transactionPartyProfileType,
              purposeSnapshot: null,
              passengerId: original.passengerId,
              passengerSnapshot: original.passengerSnapshot,
              passengerTravelId: null,
              passengerTravelSnapshot: null,
              transferRequestId: null,
              agentProfileId: null,
              agentProfileSnapshot: null,
              manualBookPageId: null,
              manualBookPageSnapshot: null,
              transactionType: original.transactionType,
              tradeMode: original.tradeMode,
              status: TransactionStatus.APPROVED,
              remarks: `Advice honour ${source.number}`.trim(),
              submittedAt: new Date(),
              approvedAt: new Date(),
              rejectedAt: null,
              approvedById: actorId,
              rejectedById: null,
              approvalRemarks: null,
              rejectionReason: null,
              isLatest: true,
              byCash: null,
              byCheque: null,
              byCard: null,
              byTransfer: null,
              byOther: amount,
              originalTransactionId: original.id,
              originatingVoucherId: source.id,
              taxRatePercent: null,
              preTcsFinalAmount: "0.00",
              tcsRatePercent: "0.00",
              tcsRateType: null,
              tcsAmount: "0.00",
              commissionAmount: "0.00",
              tdsAmount: "0.00",
              taxableAmount: "0.00",
              itemBaseAmount: "0.00",
              itemTaxableAmount: "0.00",
              itemTaxAmount: "0.00",
              additionalChargeBaseAmount: "0.00",
              additionalChargeTaxAmount: "0.00",
              igstAmount: "0.00",
              cgstAmount: "0.00",
              sgstAmount: "0.00",
              finalAmount: amount,
              loanAmount: null,
              declaredAmount: null,
              itrFiled: null,
              tcsDeclarationAccepted: null,
              isProprietorship: null,
              cdfNo: null,
              cdfIssuingAuthority: null,
              cdfApprovedUsd: null,
              cdfArrivalDate: null,
              splitMode: null,
              createdBy: actorId,
              updatedBy: actorId,
            }),
          );
          settledTransactionId = clone.id;
          // Build from the in-transaction entity. Reloading via
          // this.transactionRepository cannot see the uncommitted clone.
          const cloneSnapshot = buildEntitySnapshot(clone, txRepo);
          if (!cloneSnapshot)
            throw new NotFoundException(`Reference ${clone.id} not found`);
          settledTransactionSnapshot =
            cloneSnapshot as TransactionReferenceSnapshotValue;
        }

        await itemRepo.save(
          itemRepo.create({
            voucherId: honourVoucher.id,
            voucher: honourVoucher,
            lineNo: index + 1,
            itemTypeOptionId: sourceItem.itemTypeOptionId,
            itemTypeSnapshot: sourceItem.itemTypeSnapshot,
            subledgerPartyProfileId: sourceItem.subledgerPartyProfileId,
            subledgerPartyProfileSnapshot:
              sourceItem.subledgerPartyProfileSnapshot,
            accountId: sourceItem.accountId,
            accountSnapshot: sourceItem.accountSnapshot,
            direction: this.oppositeDirection(sourceItem.direction),
            amount: sourceItem.amount,
            settledTransactionId,
            settledTransactionSnapshot,
            createdBy: actorId,
            updatedBy: actorId,
          }),
        );
      }

      lockedSource.adviceStatus = VoucherAdviceStatus.HONOURED;
      lockedSource.pairedVoucherId = honourVoucher.id;
      lockedSource.updatedBy = actorId;
      await voucherRepo.save(lockedSource);

      return voucherRepo.findOneOrFail({
        where: { id: honourVoucher.id },
        relations: ["items"],
      });
    });
  }

  async create(
    type: VoucherType,
    dto:
      | CreatePartyVoucherDto
      | CreateJournalVoucherDto
      | CreateDepositWithdrawalVoucherDto
      | CreateAdviceVoucherDto,
    session: VoucherSession,
  ) {
    if (type === VoucherType.DEPOSIT_WITHDRAWAL) {
      return this.createDepositWithdrawal(
        dto as CreateDepositWithdrawalVoucherDto,
        session,
      );
    }
    if (type === VoucherType.ADVICE) {
      return this.createAdvice(dto as CreateAdviceVoucherDto, session);
    }
    const actorId = this.getActor(session);
    const narration = normalize(dto.narration);
    if (!narration) throw new BadRequestException("Narration is required");
    const hash = this.payloadHash(type, dto);
    const repeated = await this.findIdempotent(dto.idempotencyKey, hash);
    if (repeated) return repeated;
    const workplace = await this.resolveWorkplace(dto, session);
    await this.dayPolicy.assertTransactionDateAllowed(
      workplace.branch.id,
      actorId,
      dto.transactionDate,
      workplace.counter.id,
    );
    const [branchSnapshot, counterSnapshot, remark] = await Promise.all([
      this.snapshot(this.branchRepository, workplace.branch.id),
      this.snapshot(this.counterRepository, workplace.counter.id),
      dto.remarkOptionId
        ? this.option(dto.remarkOptionId, "VOUCHER_REMARK")
        : Promise.resolve(null),
    ]);

    let party: PartyProfile | null = null;
    let accountMode: VoucherAccountMode | null = null;
    let resolvedPaymentMethod: TransactionPaymentMethod | null = null;
    let accountType: SelectOption | null = null;
    let headerAccount: AccountProfile | null = null;
    let entityType: SelectOption | null = null;
    let advanceAccount: AccountProfile | null = null;
    if (type !== VoucherType.JOURNAL) {
      const partyDto = dto as CreatePartyVoucherDto;
      [accountType, entityType, party, advanceAccount] = await Promise.all([
        this.option(partyDto.accountTypeOptionId, "VOUCHER_ACCOUNT_TYPE"),
        this.option(partyDto.entityTypeOptionId, "ENTITYTYPE"),
        this.party(partyDto.partyProfileId),
        this.resolveAdvanceAccount(),
      ]);
      accountMode = normalizeUpper(accountType.value) as VoucherAccountMode;
      if (!Object.values(VoucherAccountMode).includes(accountMode))
        throw new BadRequestException("Unsupported voucher A/C Type");
      if (party.entityType?.id !== entityType.id)
        throw new BadRequestException(
          "Party Profile does not match selected Entity Type",
        );
      await this.assertPartyVisible(party, actorId, workplace.branch.id, session);
      headerAccount = await this.account(
        partyDto.headerAccountId,
        undefined,
        "header",
      );
      const headerLedgerTypes = [
        headerAccount.accountType?.value,
        headerAccount.accountType?.label,
      ].map(normalizeUpper);
      if (
        accountMode === VoucherAccountMode.CASH &&
        !headerLedgerTypes.includes("CASH_LEDGER")
      )
        throw new BadRequestException(
          "Cash vouchers require a CASH LEDGER account",
        );
      if (
        accountMode === VoucherAccountMode.BANK_CHEQUE &&
        !headerLedgerTypes.includes("BANK_LEDGER")
      )
        throw new BadRequestException(
          "Bank / Cheque vouchers require a BANK LEDGER account",
        );
      if (
        accountMode === VoucherAccountMode.CASH ||
        accountMode === VoucherAccountMode.PETTY_CASH
      ) {
        if (
          partyDto.paymentMethod &&
          normalizeUpper(partyDto.paymentMethod) !==
            TransactionPaymentMethod.CASH
        )
          throw new BadRequestException(
            "Cash / Petty Cash vouchers require payment mode CASH",
          );
        resolvedPaymentMethod = TransactionPaymentMethod.CASH;
      } else if (accountMode === VoucherAccountMode.CREDIT_CARD) {
        if (
          partyDto.paymentMethod &&
          normalizeUpper(partyDto.paymentMethod) !==
            TransactionPaymentMethod.CARD
        )
          throw new BadRequestException(
            "Credit Card vouchers require payment mode CARD",
          );
        resolvedPaymentMethod = TransactionPaymentMethod.CARD;
      } else if (accountMode === VoucherAccountMode.BANK_CHEQUE) {
        if (partyDto.paymentMethod) {
          if (!isTransactionPaymentMethod(partyDto.paymentMethod))
            throw new BadRequestException(
              `Payment mode must be one of: ${Object.values(TransactionPaymentMethod).join(", ")}`,
            );
          resolvedPaymentMethod = normalizeUpper(
            partyDto.paymentMethod,
          ) as TransactionPaymentMethod;
        } else {
          resolvedPaymentMethod = TransactionPaymentMethod.CHEQUE;
        }
      }
      const isBankNonCheque = isNonChequeBankPaymentMethod(
        resolvedPaymentMethod,
      );
      const isCashMethod =
        resolvedPaymentMethod === TransactionPaymentMethod.CASH;
      const hasCheque = [
        partyDto.chequeNumber,
        partyDto.chequeDate,
        partyDto.chequeBranch,
        partyDto.drawnOn,
      ].every((value) => normalize(value));
      if (accountMode === VoucherAccountMode.BANK_CHEQUE) {
        if (isBankNonCheque) {
          if (normalize(partyDto.chequeNumber))
            throw new BadRequestException(
              "Cheque number must be empty for this payment mode",
            );
          if (!normalize(partyDto.chequeDate))
            throw new BadRequestException("Cheque date is required");
        } else if (isCashMethod) {
          if (
            [
              partyDto.chequeNumber,
              partyDto.chequeDate,
              partyDto.chequeBranch,
              partyDto.drawnOn,
            ].some((value) => normalize(value))
          )
            throw new BadRequestException(
              "Cheque fields are not allowed for cash payment mode",
            );
        } else if (!hasCheque) {
          throw new BadRequestException(
            "Cheque Number, Cheque Date, Branch, and Drawn On are required",
          );
        }
      }
      if (
        accountMode !== VoucherAccountMode.BANK_CHEQUE &&
        [
          partyDto.chequeNumber,
          partyDto.chequeDate,
          partyDto.chequeBranch,
          partyDto.drawnOn,
        ].some((value) => normalize(value))
      )
        throw new BadRequestException(
          "Cheque fields are only allowed for Bank / Cheque vouchers",
        );
    }

    const resolvedItems = [] as ResolvedVoucherItem[];
    const settledTransactionIds = new Set<string>();
    for (const item of dto.items) {
      const itemType = await this.option(item.itemTypeOptionId, "VOUCHER_ITEM_TYPE");
      const itemTypeValue = normalizeUpper(itemType.value);
      const isAccountLine = isVoucherAccountItemType(itemTypeValue);
      const isBillLine = isVoucherBillItemType(itemTypeValue);

      if (type === VoucherType.JOURNAL) {
        if (!isAccountLine)
          throw new BadRequestException(
            "Journal vouchers only support Account item lines",
          );
      } else if (!isAccountLine && !isBillLine) {
        throw new BadRequestException("Unsupported voucher item type");
      }

      if (isAccountLine) {
        const accountId = normalize(item.accountId);
        if (!accountId)
          throw new BadRequestException(
            "Account item lines require accountId",
          );
        if (normalize(item.settledTransactionId))
          throw new BadRequestException(
            "Account item lines cannot settle a transaction",
          );
        const [itemAccount, subledger] = await Promise.all([
          this.account(accountId, type, "item"),
          item.subledgerPartyProfileId
            ? this.party(item.subledgerPartyProfileId)
            : Promise.resolve(null),
        ]);
        if (type !== VoucherType.JOURNAL) {
          if (!subledger)
            throw new BadRequestException(
              "Sub Ledger is required for Receipt and Payment items",
            );
          if (party!.group?.id) {
            if (
              subledger.group?.id !== party!.group.id ||
              subledger.entityType?.id !== party!.entityType?.id
            )
              throw new BadRequestException(
                "Sub Ledger must match the header Party Group and Entity Type",
              );
          } else if (subledger.id !== party!.id)
            throw new BadRequestException(
              "Without a Party Group, the header Party must be used as Sub Ledger",
            );
        }
        if (subledger)
          await this.assertPartyVisible(subledger, actorId, workplace.branch.id, session);
        resolvedItems.push({
          kind: "ACCOUNT",
          dto: item,
          type: itemType,
          account: itemAccount,
          subledger,
        });
        continue;
      }

      const settledTransactionId = normalize(item.settledTransactionId);
      if (!settledTransactionId)
        throw new BadRequestException(
          "Bill item lines require settledTransactionId",
        );
      if (normalize(item.accountId))
        throw new BadRequestException(
          "Bill item lines must not specify accountId",
        );
      if (settledTransactionIds.has(settledTransactionId))
        throw new BadRequestException(
          "The same transaction cannot be settled twice in one voucher",
        );
      settledTransactionIds.add(settledTransactionId);

      const billType = voucherBillTransactionType(itemTypeValue);
      const expectedDirection =
        billType === "SALE"
          ? VoucherEntryDirection.CREDIT
          : VoucherEntryDirection.DEBIT;
      if (item.direction !== expectedDirection)
        throw new BadRequestException(
          "Bill item direction does not match the selected profile",
        );

      const billSubledger = party!;
      if (item.subledgerPartyProfileId && item.subledgerPartyProfileId !== party!.id)
        throw new BadRequestException(
          "Bill item subledger must match the header party",
        );
      await this.assertPartyVisible(billSubledger, actorId, workplace.branch.id, session);
      resolvedItems.push({
        kind: "BILL",
        dto: { ...item, direction: expectedDirection },
        type: itemType,
        direction: expectedDirection,
        subledger: billSubledger,
        settledTransactionId,
      });
    }

    const totals = this.calculate(
      type,
      resolvedItems.map((row) => row.dto),
    );

    const number = await this.additionalSettings.reserveTransactionNumber(
      VOUCHER_NUMBER_SERIES[type],
      workplace.branch.code,
      new Date(),
    );
    return this.database2
      .transaction(async (manager) => {
        const voucherRepo = manager.getRepository(AccountingVoucher);
        const itemRepo = manager.getRepository(AccountingVoucherItem);
        const partyDto =
          type === VoucherType.JOURNAL ? null : (dto as CreatePartyVoucherDto);
        const voucher = await voucherRepo.save(
          voucherRepo.create({
            voucherType: type,
            number,
            idempotencyKey: dto.idempotencyKey,
            payloadHash: hash,
            transactionDate: dto.transactionDate.slice(0, 10),
            branchId: workplace.branch.id,
            branchSnapshot,
            counterId: workplace.counter.id,
            counterSnapshot,
            accountTypeOptionId: accountType?.id ?? null,
            accountTypeSnapshot: accountType
              ? await this.snapshot(this.optionRepository, accountType.id)
              : null,
            accountMode,
            headerAccountId: headerAccount?.id ?? null,
            headerAccountSnapshot: headerAccount
              ? await this.snapshot(this.accountRepository, headerAccount.id)
              : null,
            entityTypeOptionId: entityType?.id ?? null,
            entityTypeSnapshot: entityType
              ? await this.snapshot(this.optionRepository, entityType.id)
              : null,
            partyProfileId: party?.id ?? null,
            partyProfileSnapshot: party
              ? await this.snapshot(this.partyRepository, party.id)
              : null,
            ...(party && entityType && partyDto
              ? resolveVoucherPan(party, entityType, partyDto)
              : { panNumber: null, panName: null, panDob: null }),
            chequeNumber:
              accountMode === VoucherAccountMode.BANK_CHEQUE &&
              !isNonChequeBankPaymentMethod(resolvedPaymentMethod) &&
              resolvedPaymentMethod !== TransactionPaymentMethod.CASH
                ? normalize(partyDto?.chequeNumber) || null
                : null,
            normalizedChequeNumber:
              accountMode === VoucherAccountMode.BANK_CHEQUE &&
              !isNonChequeBankPaymentMethod(resolvedPaymentMethod) &&
              resolvedPaymentMethod !== TransactionPaymentMethod.CASH
                ? normalizeUpper(partyDto?.chequeNumber) || null
                : null,
            chequeDate:
              accountMode === VoucherAccountMode.BANK_CHEQUE &&
              resolvedPaymentMethod !== TransactionPaymentMethod.CASH
                ? normalize(partyDto?.chequeDate).slice(0, 10) || null
                : null,
            chequeBranch:
              accountMode === VoucherAccountMode.BANK_CHEQUE &&
              resolvedPaymentMethod !== TransactionPaymentMethod.CASH
                ? normalize(partyDto?.chequeBranch) || null
                : null,
            drawnOn:
              accountMode === VoucherAccountMode.BANK_CHEQUE &&
              resolvedPaymentMethod !== TransactionPaymentMethod.CASH
                ? normalize(partyDto?.drawnOn) || null
                : null,
            paymentMethod: resolvedPaymentMethod,
            ...(partyDto ? resolveClearanceFields(partyDto) : {}),
            remarkOptionId: remark?.id ?? null,
            remarkSnapshot: remark
              ? await this.snapshot(this.optionRepository, remark.id)
              : null,
            narration,
            ...totals,
            advanceControlAccountId: advanceAccount?.id ?? null,
            advanceControlAccountSnapshot: advanceAccount
              ? await this.snapshot(this.accountRepository, advanceAccount.id)
              : null,
            createdBy: actorId,
            updatedBy: actorId,
          }),
        );
        const billSettlements: Array<{
          transaction: Transaction;
          amountCents: number;
        }> = [];
        for (let index = 0; index < resolvedItems.length; index++) {
          const row = resolvedItems[index];
          if (row.kind === "ACCOUNT") {
            await itemRepo.save(
              itemRepo.create({
                voucherId: voucher.id,
                voucher,
                lineNo: index + 1,
                itemTypeOptionId: row.type.id,
                itemTypeSnapshot: await this.snapshot(
                  this.optionRepository,
                  row.type.id,
                ),
                subledgerPartyProfileId: row.subledger?.id ?? null,
                subledgerPartyProfileSnapshot: row.subledger
                  ? await this.snapshot(this.partyRepository, row.subledger.id)
                  : null,
                accountId: row.account.id,
                accountSnapshot: await this.snapshot(
                  this.accountRepository,
                  row.account.id,
                ),
                direction: row.dto.direction,
                amount: money(cents(row.dto.amount)),
                settledTransactionId: null,
                settledTransactionSnapshot: null,
                createdBy: actorId,
                updatedBy: actorId,
              }),
            );
            continue;
          }

          const txRepo = manager.getRepository(Transaction);
          const settledTransaction = await txRepo
            .createQueryBuilder("tx")
            .where("tx.id = :id", { id: row.settledTransactionId })
            .setLock("pessimistic_write")
            .getOne();
          if (!settledTransaction)
            throw new NotFoundException("Settled transaction not found");
          const amountCents = cents(row.dto.amount);
          this.validateSettledBillTransaction(
            settledTransaction,
            row.type.value,
            party!.id,
            workplace.branch.id,
            dto.transactionDate,
            amountCents,
          );
          const controlAccount = await this.resolveBillControlAccount(
            row.type.value,
          );
          await itemRepo.save(
            itemRepo.create({
              voucherId: voucher.id,
              voucher,
              lineNo: index + 1,
              itemTypeOptionId: row.type.id,
              itemTypeSnapshot: await this.snapshot(
                this.optionRepository,
                row.type.id,
              ),
              subledgerPartyProfileId: row.subledger?.id ?? null,
              subledgerPartyProfileSnapshot: row.subledger
                ? await this.snapshot(this.partyRepository, row.subledger.id)
                : null,
              accountId: controlAccount.id,
              accountSnapshot: await this.snapshot(
                this.accountRepository,
                controlAccount.id,
              ),
              direction: row.direction,
              amount: money(amountCents),
              settledTransactionId: settledTransaction.id,
              settledTransactionSnapshot: await this.snapshot(
                this.transactionRepository,
                settledTransaction.id,
              ),
              createdBy: actorId,
              updatedBy: actorId,
            }),
          );
          billSettlements.push({ transaction: settledTransaction, amountCents });
        }
        if (accountMode && billSettlements.length) {
          const txRepo = manager.getRepository(Transaction);
          for (const settlement of billSettlements) {
            this.bumpBillSettlement(
              settlement.transaction,
              settlement.amountCents,
              accountMode,
              actorId,
            );
            await txRepo.save(settlement.transaction);
          }
        }
        return voucherRepo.findOneOrFail({
          where: { id: voucher.id },
          relations: ["items"],
        });
      })
      .catch(async (error) => {
        if (
          error?.code === "23505" &&
          String(error?.constraint ?? "").includes("idempotency")
        ) {
          const existing = await this.findIdempotent(dto.idempotencyKey, hash);
          if (existing) return existing;
        }
        if (
          error?.code === "23505" &&
          String(error?.constraint ?? "").includes("cheque")
        )
          throw new ConflictException(
            "Cheque Number already exists for this voucher type and account",
          );
        throw error;
      });
  }

  async list(
    type: VoucherType,
    query: VoucherListQueryDto,
    session: VoucherSession,
  ) {
    this.getActor(session);
    const pagination = normalizePagination(query);
    const qb = this.voucherRepository
      .createQueryBuilder("voucher")
      .leftJoinAndSelect("voucher.items", "items")
      .where("voucher.voucherType = :type", { type });
    if (!(session.isAdmin || session.isHo || session.isHoStaff)) {
      if (!session.activeBranchId)
        return buildPaginatedResponse([], 0, pagination);
      qb.andWhere("voucher.branchId = :branchId", {
        branchId: session.activeBranchId,
      });
    } else if (query.branchId)
      qb.andWhere("voucher.branchId = :branchId", { branchId: query.branchId });
    if (query.partyProfileId)
      qb.andWhere("voucher.partyProfileId = :partyProfileId", {
        partyProfileId: query.partyProfileId,
      });
    if (query.dateFrom)
      qb.andWhere("voucher.transactionDate >= :dateFrom", {
        dateFrom: query.dateFrom.slice(0, 10),
      });
    if (query.dateTo)
      qb.andWhere("voucher.transactionDate <= :dateTo", {
        dateTo: query.dateTo.slice(0, 10),
      });
    if (query.search)
      qb.andWhere(
        new Brackets((b) =>
          b
            .where("voucher.number ILIKE :search", {
              search: `%${query.search}%`,
            })
            .orWhere("voucher.narration ILIKE :search", {
              search: `%${query.search}%`,
            }),
        ),
      );
    qb.orderBy("voucher.transactionDate", "DESC").addOrderBy(
      "voucher.createdAt",
      "DESC",
    );
    applyPagination(qb, pagination);
    const [data, total] = await qb.getManyAndCount();
    return buildPaginatedResponse(data, total, pagination);
  }

  async findById(type: VoucherType, id: string, session: VoucherSession) {
    this.getActor(session);
    const voucher = await this.voucherRepository.findOne({
      where: { id, voucherType: type },
      relations: ["items", "logs"],
      order: { logs: { performedAt: "DESC" } },
    });
    if (!voucher) throw new NotFoundException("Voucher not found");
    const privileged = Boolean(
      session.isAdmin || session.isHo || session.isHoStaff,
    );
    if (!privileged) {
      const isOwnBranch = voucher.branchId === session.activeBranchId;
      const isPendingHonourDestination =
        type === VoucherType.ADVICE &&
        voucher.adviceRole === VoucherAdviceRole.ISSUER &&
        voucher.adviceStatus === VoucherAdviceStatus.PENDING_HONOUR &&
        voucher.destinationBranchId === session.activeBranchId;
      if (!isOwnBranch && !isPendingHonourDestination)
        throw new ForbiddenException("Voucher is outside the active branch");
    }
    return voucher;
  }

  async recordPrint(
    type: VoucherType,
    id: string,
    dto: RecordVoucherPrintDto,
    session: VoucherSession,
  ): Promise<{
    message: string;
    copyType: VoucherPrintCopyType;
  }> {
    if (
      type !== VoucherType.RECEIPT &&
      type !== VoucherType.PAYMENT &&
      type !== VoucherType.JOURNAL &&
      type !== VoucherType.DEPOSIT_WITHDRAWAL &&
      type !== VoucherType.ADVICE
    ) {
      throw new BadRequestException(
        "Print is only supported for Receipt, Payment, Journal, Deposit/Withdrawal, and Advice vouchers",
      );
    }

    const actorId = this.getActor(session);
    await this.findById(type, id, session);

    if (dto.sendEmail) {
      throw new BadRequestException(
        "Email delivery for voucher print is not enabled yet",
      );
    }

    const existingPrintCount = await this.voucherLogRepository.count({
      where: {
        voucherId: id,
        action: VoucherLogAction.PRINT,
      },
    });
    const copyType =
      existingPrintCount === 0
        ? VoucherPrintCopyType.CUSTOMER_COPY
        : VoucherPrintCopyType.DUPLICATE_COPY;
    const message =
      copyType === VoucherPrintCopyType.DUPLICATE_COPY
        ? "Duplicate copy printed"
        : "Original copy printed";
    const performedByName = await this.resolveActorName(actorId);

    await this.voucherLogRepository.save(
      this.voucherLogRepository.create({
        voucherId: id,
        action: VoucherLogAction.PRINT,
        message,
        metadata: {
          copyType,
          requestedCopyType: dto.copyType ?? null,
          sendEmail: Boolean(dto.sendEmail),
          recipientEmail: dto.recipientEmail || null,
          subject: dto.subject || null,
          emailMessageId: null,
        },
        performedById: actorId,
        performedByName,
        createdBy: actorId,
        updatedBy: actorId,
      }),
    );

    return {
      message,
      copyType,
    };
  }

  async nextNumber(
    type: VoucherType,
    branchId: string,
    session: VoucherSession,
  ) {
    this.getActor(session);
    const effectiveBranchId =
      session.isAdmin || session.isHo || session.isHoStaff
        ? branchId
        : normalize(session.activeBranchId);
    const branch = await this.branchRepository.findOne({
      where: { id: effectiveBranchId },
    });
    if (!branch) throw new NotFoundException("Branch not found");
    return this.additionalSettings.getTransactionNumberPreview(
      VOUCHER_NUMBER_SERIES[type],
      branch.code,
      new Date(),
    );
  }

  async available(
    type: VoucherType.RECEIPT | VoucherType.PAYMENT,
    query: AvailableAdvanceQueryDto,
    session: VoucherSession,
  ) {
    const actorId = this.getActor(session);
    const workplace = await this.resolveWorkplace(
      { branchId: query.branchId, counterId: query.counterId },
      session,
    );
    if (
      workplace.branch.id !== query.branchId ||
      workplace.counter.id !== query.counterId
    )
      throw new ForbiddenException(
        "Advance lookup is outside the active workplace",
      );
    await this.dayPolicy.assertTransactionDateAllowed(
      workplace.branch.id,
      actorId,
      query.transactionDate,
      workplace.counter.id,
    );
    const effectiveBranch = workplace.branch.id;
    const party = await this.party(query.partyProfileId);
    await this.assertPartyVisible(party, actorId, effectiveBranch, session);
    const panNumber = normalizePan(query.panNumber);
    if (!/^[A-Z]{5}[0-9]{4}[A-Z]$/.test(panNumber))
      throw new BadRequestException(
        "PAN Number must be a valid 10-character Indian PAN",
      );
    const expectedMode =
      query.paymentMethod === TransactionPaymentMethod.CASH
        ? VoucherAccountMode.CASH
        : VoucherAccountMode.BANK_CHEQUE;
    const availableQuery = this.voucherRepository
      .createQueryBuilder("voucher")
      .leftJoin(
        "voucher.applications",
        "application",
        `application.state IN (:...states)`,
        {
          states: [
            VoucherAdvanceApplicationState.RESERVED,
            VoucherAdvanceApplicationState.APPLIED,
          ],
        },
      )
      .leftJoin("application.transaction", "applicationTransaction")
      .select("voucher")
      .addSelect(
        `COALESCE(SUM(CASE WHEN application.state = 'APPLIED' OR (application.state = 'RESERVED' AND "applicationTransaction"."status" = 'DRAFT' AND "applicationTransaction"."is_latest" = true AND (:excludeId::uuid IS NULL OR "applicationTransaction"."id" <> :excludeId)) THEN application.amount ELSE 0 END), 0)`,
        "consumed",
      )
      .where("voucher.voucherType = :type", { type })
      .andWhere("voucher.partyProfileId = :partyId", { partyId: party.id })
      .andWhere("UPPER(COALESCE(voucher.panNumber, '')) = :panNumber", {
        panNumber,
      })
      .andWhere("voucher.branchId = :branchId", { branchId: effectiveBranch })
      .andWhere("voucher.transactionDate <= :transactionDate", {
        transactionDate: query.transactionDate.slice(0, 10),
      })
      .andWhere("voucher.accountMode = :mode", { mode: expectedMode })
      .andWhere("voucher.advanceControlAccountId IS NOT NULL")
      .setParameter("excludeId", query.excludeTransactionId ?? null)
      .groupBy("voucher.id")
      .having(
        'voucher.finalAmount > COALESCE(SUM(CASE WHEN application.state = \'APPLIED\' OR (application.state = \'RESERVED\' AND "applicationTransaction"."status" = \'DRAFT\' AND "applicationTransaction"."is_latest" = true AND (:excludeId::uuid IS NULL OR "applicationTransaction"."id" <> :excludeId)) THEN application.amount ELSE 0 END), 0)',
      );
    if (query.search)
      availableQuery.andWhere("voucher.number ILIKE :advanceSearch", {
        advanceSearch: `%${query.search.trim()}%`,
      });
    const rows = await availableQuery
      .orderBy("voucher.transactionDate", "ASC")
      .addOrderBy("voucher.number", "ASC")
      .getRawAndEntities();

    const receiptIds = rows.entities.map((e) => e.id);
    const { refundConsumedMap, adjustmentConsumedMap } =
      await this.getAdvanceRefundAndAdjustmentConsumed(
        this.database2,
        receiptIds,
      );

    return rows.entities
      .map((voucher, index) => {
        const consumedBills = cents(rows.raw[index]?.consumed ?? 0);
        const consumedRefunds = refundConsumedMap.get(voucher.id) ?? 0;
        const consumedAdjustments = adjustmentConsumedMap.get(voucher.id) ?? 0;
        const totalConsumed =
          consumedBills + consumedRefunds + consumedAdjustments;
        const availableAmount = money(
          Math.max(0, cents(voucher.finalAmount) - totalConsumed),
        );
        return {
          ...voucher,
          items: undefined,
          applications: undefined,
          availableAmount,
        };
      })
      .filter((v) => Number(v.availableAmount) > 0);
  }

  private async getAdvanceRefundAndAdjustmentConsumed(
    queryable: Pick<DataSource, "query">,
    receiptIds: string[],
  ): Promise<{
    refundConsumedMap: Map<string, number>;
    adjustmentConsumedMap: Map<string, number>;
  }> {
    const refundConsumedMap = new Map<string, number>();
    const adjustmentConsumedMap = new Map<string, number>();
    if (!receiptIds.length) {
      return { refundConsumedMap, adjustmentConsumedMap };
    }

    try {
      const refundRows: Array<{
        voucherId?: string;
        voucherid?: string;
        totalRefunded?: string | number;
        totalrefunded?: string | number;
      }> = await queryable.query(
        `
          SELECT
            ari.receipt_voucher_id::text AS "voucherId",
            COALESCE(SUM(ari.refund_amount), 0)::text AS "totalRefunded"
          FROM advance_refund_items ari
          INNER JOIN advance_refund ar ON ar.id = ari.advance_refund_id
          WHERE ari.receipt_voucher_id = ANY($1::uuid[])
            AND ar.status <> 'CANCELLED'
            AND ar.deleted_at IS NULL
            AND ari.deleted_at IS NULL
          GROUP BY ari.receipt_voucher_id
        `,
        [receiptIds],
      );
      refundRows.forEach((r) => {
        const voucherId = String(r.voucherId ?? r.voucherid ?? "").trim();
        if (!voucherId) return;
        refundConsumedMap.set(
          voucherId,
          cents(r.totalRefunded ?? r.totalrefunded ?? 0),
        );
      });
    } catch {
      // Table may not exist yet in test environment prior to migration
    }

    try {
      const adjustmentRows: Array<{
        voucherId?: string;
        voucherid?: string;
        totalAdjusted?: string | number;
        totaladjusted?: string | number;
      }> = await queryable.query(
        `
          SELECT
            aa.receipt_voucher_id::text AS "voucherId",
            COALESCE(SUM(aa.total_adjustment_amount), 0)::text AS "totalAdjusted"
          FROM advance_adjustment aa
          WHERE aa.receipt_voucher_id = ANY($1::uuid[])
            AND aa.status <> 'CANCELLED'
            AND aa.deleted_at IS NULL
          GROUP BY aa.receipt_voucher_id
        `,
        [receiptIds],
      );
      adjustmentRows.forEach((r) => {
        const voucherId = String(r.voucherId ?? r.voucherid ?? "").trim();
        if (!voucherId) return;
        adjustmentConsumedMap.set(
          voucherId,
          cents(r.totalAdjusted ?? r.totaladjusted ?? 0),
        );
      });
    } catch {
      // Column/table may not exist yet before migration
    }

    return { refundConsumedMap, adjustmentConsumedMap };
  }

  async outstandingBills(
    voucherType:
      | VoucherType.RECEIPT
      | VoucherType.PAYMENT
      | VoucherType.ADVICE,
    query: OutstandingBillsQueryDto,
    session: VoucherSession,
  ) {
    const actorId = this.getActor(session);
    const workplace = await this.resolveWorkplace(
      { branchId: query.branchId, counterId: query.counterId },
      session,
    );
    if (
      workplace.branch.id !== query.branchId ||
      workplace.counter.id !== query.counterId
    )
      throw new ForbiddenException(
        "Outstanding bills lookup is outside the active workplace",
      );
    const party = await this.party(query.partyProfileId);
    await this.assertPartyVisible(party, actorId, workplace.branch.id, session);

    const slug = normalizeUpper(query.slug);
    if (!isVoucherBillItemType(slug))
      throw new BadRequestException("Invalid bill item type slug");
    const billTransactionType = voucherBillTransactionType(slug);
    if (!billTransactionType)
      throw new BadRequestException("Invalid bill item type slug");
    const panNumber = String(query.panNumber ?? "")
      .trim()
      .toUpperCase();
    if (!/^[A-Z]{5}[0-9]{4}[A-Z]$/.test(panNumber))
      throw new BadRequestException("PAN Number must be a valid 10-character Indian PAN");

    // Selected party + PAN + sale/purchase type (from item type).
    // Same INDIVI profile can be reused with different PANs, so PAN is required.
    // Branch is not applied so bills from any branch can be settled.
    const pagination = normalizePagination(query);
    const qb = this.transactionRepository
      .createQueryBuilder("tx")
      .where("tx.deletedAt IS NULL")
      .andWhere("tx.isLatest = true")
      .andWhere("tx.status = :status", { status: TransactionStatus.APPROVED })
      .andWhere("tx.partyProfileId = :partyProfileId", {
        partyProfileId: party.id,
      })
      .andWhere("tx.transactionType = :billTransactionType", {
        billTransactionType,
      })
      .andWhere(
        `UPPER(COALESCE(tx.passenger_snapshot->>'panNumber', '')) = :panNumber`,
        { panNumber },
      )
      .andWhere("tx.transactionDate <= :transactionDate", {
        transactionDate: query.transactionDate.slice(0, 10),
      })
      .andWhere(
        `(tx.final_amount - COALESCE(tx.by_cash, 0) - COALESCE(tx.by_cheque, 0) - COALESCE(tx.by_card, 0) - COALESCE(tx.by_transfer, 0) - COALESCE(tx.by_other, 0)) > 0`,
      );
    if (query.search)
      qb.andWhere("tx.number ILIKE :search", {
        search: `%${query.search.trim()}%`,
      });
    qb.orderBy("tx.transactionDate", "ASC").addOrderBy("tx.number", "ASC");
    applyPagination(qb, pagination);
    const [transactions, total] = await qb.getManyAndCount();
    const data = transactions.map((transaction) => ({
      id: transaction.id,
      number: transaction.number,
      transactionDate: transaction.transactionDate,
      transactionType: transaction.transactionType,
      slug: transaction.slug,
      partyProfileId: transaction.partyProfileId,
      partyProfileSnapshot: transaction.partyProfileSnapshot,
      passengerId: transaction.passengerId,
      passengerSnapshot: transaction.passengerSnapshot,
      finalAmount: transaction.finalAmount,
      byCash: transaction.byCash,
      byCheque: transaction.byCheque,
      byCard: transaction.byCard,
      byTransfer: transaction.byTransfer,
      byOther: transaction.byOther,
      outstanding: money(this.billOutstandingCents(transaction)),
      branchId: transaction.branchId,
    }));
    return buildPaginatedResponse(data, total, pagination);
  }

  async prepareAdvancePayment(input: {
    voucherId: string;
    amount: string | number;
    transactionType: TransactionType;
    paymentMethod: TransactionPaymentMethod;
    partyProfileId: string;
    branchId: string;
    transactionDate: string | Date | null;
  }) {
    const voucher = await this.voucherRepository.findOne({
      where: { id: input.voucherId },
    });
    if (!voucher) throw new NotFoundException("Advance voucher not found");
    const expectedType =
      input.transactionType === TransactionType.SALE
        ? VoucherType.RECEIPT
        : VoucherType.PAYMENT;
    const expectedMode =
      input.paymentMethod === TransactionPaymentMethod.CASH
        ? VoucherAccountMode.CASH
        : VoucherAccountMode.BANK_CHEQUE;
    if (
      voucher.voucherType !== expectedType ||
      voucher.accountMode !== expectedMode
    )
      throw new BadRequestException(
        "Advance voucher does not match transaction direction and settlement mode",
      );
    if (
      voucher.partyProfileId !== input.partyProfileId ||
      voucher.branchId !== input.branchId
    )
      throw new BadRequestException(
        "Advance voucher does not match transaction party and branch",
      );
    if (
      (toDateOnly(voucher.transactionDate) ?? "") >
      (toDateOnly(input.transactionDate) ?? "")
    )
      throw new BadRequestException(
        "Advance voucher date cannot be after transaction date",
      );
    await this.party(input.partyProfileId);
    const amount = cents(input.amount);
    if (amount <= 0 || amount > cents(voucher.finalAmount))
      throw new BadRequestException("Advance applied amount is invalid");
    if (
      !voucher.advanceControlAccountId ||
      !voucher.advanceControlAccountSnapshot
    )
      throw new BadRequestException(
        "Advance voucher has no frozen control account",
      );
    return { voucher, amount: money(amount) };
  }

  async reserveApplications(
    manager: EntityManager,
    transaction: Transaction,
    paymentRows: TransactionPayment[],
    applications: Array<AdvanceApplicationPayloadDto | null>,
    actorId: string,
  ) {
    const applicationRepo = manager.getRepository(VoucherAdvanceApplication);
    const voucherRepo = manager.getRepository(AccountingVoucher);
    const seen = new Set<string>();
    for (let index = 0; index < applications.length; index++) {
      const request = applications[index];
      if (!request) continue;
      if (seen.has(request.voucherId))
        throw new BadRequestException(
          "The same advance voucher cannot be selected twice in one transaction",
        );
      seen.add(request.voucherId);
      const voucher = await voucherRepo
        .createQueryBuilder("voucher")
        .where("voucher.id = :id", { id: request.voucherId })
        .setLock("pessimistic_write")
        .getOne();
      if (!voucher) throw new NotFoundException("Advance voucher not found");
      const expectedType =
        transaction.transactionType === TransactionType.SALE
          ? VoucherType.RECEIPT
          : VoucherType.PAYMENT;
      if (
        voucher.voucherType !== expectedType ||
        voucher.partyProfileId !== transaction.partyProfileId ||
        voucher.branchId !== transaction.branchId
      )
        throw new BadRequestException(
          "Advance voucher is not eligible for this transaction",
        );
      if (
        (toDateOnly(voucher.transactionDate) ?? "") >
        (toDateOnly(transaction.transactionDate) ?? "")
      )
        throw new BadRequestException(
          "Advance voucher date cannot be after transaction date",
        );
      const requested = cents(request.amount);
      if (requested <= 0)
        throw new BadRequestException(
          "Advance applied amount must be greater than zero",
        );
      const consumed = await applicationRepo
        .createQueryBuilder("application")
        .leftJoin("application.transaction", "tx")
        .select("COALESCE(SUM(application.amount), 0)", "amount")
        .where("application.voucherId = :voucherId", { voucherId: voucher.id })
        .andWhere(
          `application.state = 'APPLIED' OR (application.state = 'RESERVED' AND "tx"."status" = 'DRAFT' AND "tx"."is_latest" = true AND "tx"."id" <> :transactionId)`,
          { transactionId: transaction.id },
        )
        .getRawOne();
      const { refundConsumedMap, adjustmentConsumedMap } =
        await this.getAdvanceRefundAndAdjustmentConsumed(manager, [voucher.id]);
      const otherConsumed =
        (refundConsumedMap.get(voucher.id) ?? 0) +
        (adjustmentConsumedMap.get(voucher.id) ?? 0);
      if (
        requested >
        cents(voucher.finalAmount) - cents(consumed?.amount ?? 0) - otherConsumed
      )
        throw new ConflictException(
          `Advance ${voucher.number} no longer has sufficient available balance`,
        );
      const payment = paymentRows[index];
      if (!payment)
        throw new BadRequestException("Advance payment row was not persisted");
      await applicationRepo.save(
        applicationRepo.create({
          voucherId: voucher.id,
          voucher,
          transactionId: transaction.id,
          transaction,
          transactionPaymentId: payment.id,
          transactionPayment: payment,
          amount: money(requested),
          state:
            transaction.status === TransactionStatus.APPROVED
              ? VoucherAdvanceApplicationState.APPLIED
              : VoucherAdvanceApplicationState.RESERVED,
          reservedAt:
            transaction.status === TransactionStatus.DRAFT ? new Date() : null,
          appliedAt:
            transaction.status === TransactionStatus.APPROVED
              ? new Date()
              : null,
          releasedAt: null,
          createdBy: actorId,
          updatedBy: actorId,
        }),
      );
    }
  }

  async applyReservations(
    manager: EntityManager,
    transactionId: string,
    actorId: string,
  ) {
    const repo = manager.getRepository(VoucherAdvanceApplication);
    const rows = await repo
      .createQueryBuilder("application")
      .where("application.transactionId = :transactionId", { transactionId })
      .setLock("pessimistic_write")
      .getMany();
    for (const row of rows) {
      if (row.state === VoucherAdvanceApplicationState.APPLIED) continue;
      if (row.state !== VoucherAdvanceApplicationState.RESERVED)
        throw new ConflictException("Advance reservation is no longer active");
      const voucher = await manager
        .getRepository(AccountingVoucher)
        .createQueryBuilder("voucher")
        .where("voucher.id = :voucherId", { voucherId: row.voucherId })
        .setLock("pessimistic_write")
        .getOne();
      if (!voucher)
        throw new NotFoundException(
          "Advance voucher not found during approval",
        );
      const consumption = await repo
        .createQueryBuilder("application")
        .leftJoin("application.transaction", "tx")
        .select("COALESCE(SUM(application.amount), 0)", "amount")
        .where("application.voucherId = :voucherId", { voucherId: voucher.id })
        .andWhere(
          `application.state = 'APPLIED' OR (application.state = 'RESERVED' AND (("tx"."status" = 'DRAFT' AND "tx"."is_latest" = true) OR application.id = :applicationId))`,
          { applicationId: row.id },
        )
        .getRawOne();
      const { refundConsumedMap, adjustmentConsumedMap } =
        await this.getAdvanceRefundAndAdjustmentConsumed(manager, [voucher.id]);
      const otherConsumed =
        (refundConsumedMap.get(voucher.id) ?? 0) +
        (adjustmentConsumedMap.get(voucher.id) ?? 0);
      if (
        cents(consumption?.amount ?? 0) + otherConsumed >
        cents(voucher.finalAmount)
      )
        throw new ConflictException(
          `Advance ${voucher.number} no longer has sufficient available balance`,
        );
      row.state = VoucherAdvanceApplicationState.APPLIED;
      row.appliedAt = new Date();
      row.updatedBy = actorId;
      await repo.save(row);
    }
  }

  async getAdvanceControlAccount() {
    return this.resolveAdvanceAccount();
  }

  async getBranchControlAccount() {
    return this.resolveBranchControlAccount();
  }

  /**
   * Internal Receipt/Payment create for Credit Request Fund approval.
   * Leaves advanceControlAccountId null so vouchers are not usable as advances.
   * Supports party or branch item subledger. Does not change manual voucher validation.
   */
  async createSystemVoucher(
    input: {
      voucherType: VoucherType.RECEIPT | VoucherType.PAYMENT;
      transactionDate: string;
      branchId: string;
      counterId: string;
      accountTypeOptionId: string;
      accountMode: VoucherAccountMode;
      headerAccountId: string;
      entityTypeOptionId: string;
      partyProfileId: string;
      panNumber?: string | null;
      panName?: string | null;
      panDob?: string | null;
      paymentMethod?: TransactionPaymentMethod | null;
      chequeNumber?: string | null;
      chequeDate?: string | null;
      chequeBranch?: string | null;
      drawnOn?: string | null;
      remarkOptionId?: string | null;
      narration: string;
      idempotencyKey: string;
      itemAccountId: string;
      itemDirection: VoucherEntryDirection;
      itemAmount: string;
      subledgerPartyProfileId?: string | null;
      subledgerBranchId?: string | null;
      /** Bank header may reuse a non-INR ledger already accepted on the source payment. */
      requireHeaderInr?: boolean;
    },
    session: VoucherSession,
    manager?: EntityManager,
  ): Promise<AccountingVoucher> {
    const actorId = this.getActor(session);
    const hash = createHash("sha256")
      .update(JSON.stringify(input))
      .digest("hex");

    const run = async (tx: EntityManager) => {
      const existing = await tx.getRepository(AccountingVoucher).findOne({
        where: { idempotencyKey: input.idempotencyKey },
        relations: ["items"],
      });
      if (existing) {
        if (existing.payloadHash !== hash)
          throw new ConflictException(
            "Idempotency key already used with a different payload",
          );
        return existing;
      }

      const workplace = await this.resolveWorkplace(
        { branchId: input.branchId, counterId: input.counterId },
        {
          ...session,
          isAdmin: true,
          isHo: true,
          activeBranchId: input.branchId,
          activeCounterId: input.counterId,
        },
      );
      await this.dayPolicy.assertTransactionDateAllowed(
        workplace.branch.id,
        actorId,
        input.transactionDate,
        workplace.counter.id,
      );

      const [
        branchSnapshot,
        counterSnapshot,
        accountType,
        entityType,
        party,
        headerAccount,
        itemAccount,
        itemType,
        remark,
        subledgerParty,
        subledgerBranch,
      ] = await Promise.all([
        this.snapshot(this.branchRepository, workplace.branch.id),
        this.snapshot(this.counterRepository, workplace.counter.id),
        this.option(input.accountTypeOptionId, "VOUCHER_ACCOUNT_TYPE"),
        this.option(input.entityTypeOptionId, "ENTITYTYPE"),
        this.party(input.partyProfileId),
        this.account(input.headerAccountId, undefined, "header", {
          requireInr: input.requireHeaderInr !== false,
        }),
        this.account(input.itemAccountId, undefined, "header"),
        this.optionByValue("VOUCHER_ITEM_TYPE", VoucherItemTypeValue.ACCOUNT),
        input.remarkOptionId
          ? this.option(input.remarkOptionId, "VOUCHER_REMARK")
          : Promise.resolve(null),
        input.subledgerPartyProfileId
          ? this.party(input.subledgerPartyProfileId)
          : Promise.resolve(null),
        input.subledgerBranchId
          ? this.branchRepository.findOne({
              where: { id: input.subledgerBranchId },
            })
          : Promise.resolve(null),
      ]);

      if (input.subledgerBranchId && !subledgerBranch)
        throw new NotFoundException("Sub ledger branch not found");
      if (input.subledgerPartyProfileId && input.subledgerBranchId)
        throw new BadRequestException(
          "Item cannot have both party and branch subledger",
        );
      if (!input.subledgerPartyProfileId && !input.subledgerBranchId)
        throw new BadRequestException(
          "System voucher item requires a party or branch subledger",
        );

      const accountMode = input.accountMode;
      if (normalizeUpper(accountType.value) !== accountMode)
        throw new BadRequestException(
          "System voucher A/C Type does not match account mode",
        );

      const pan = resolveVoucherPan(party, entityType, {
        panNumber: input.panNumber ?? undefined,
        panName: input.panName ?? undefined,
        panDob: input.panDob ?? undefined,
      });

      const itemDto: CreateVoucherItemDto = {
        itemTypeOptionId: itemType.id,
        accountId: itemAccount.id,
        direction: input.itemDirection,
        amount: input.itemAmount,
        subledgerPartyProfileId: subledgerParty?.id ?? null,
      };
      const totals = this.calculate(input.voucherType, [itemDto]);

      let advanceAccount: AccountProfile | null = null;
      try {
        advanceAccount = await this.resolveAdvanceAccount();
      } catch {
        advanceAccount = null;
      }
      const isAdvanceReceipt =
        input.voucherType === VoucherType.RECEIPT &&
        input.itemDirection === VoucherEntryDirection.CREDIT &&
        advanceAccount !== null &&
        itemAccount.id === advanceAccount.id;

      const voucherRepo = tx.getRepository(AccountingVoucher);
      const itemRepo = tx.getRepository(AccountingVoucherItem);
      const number = await this.additionalSettings.reserveTransactionNumber(
        VOUCHER_NUMBER_SERIES[input.voucherType],
        workplace.branch.code,
        new Date(input.transactionDate),
      );

      const voucher = await voucherRepo.save(
        voucherRepo.create({
          voucherType: input.voucherType,
          number,
          idempotencyKey: input.idempotencyKey,
          payloadHash: hash,
          transactionDate: input.transactionDate.slice(0, 10),
          branchId: workplace.branch.id,
          branchSnapshot,
          counterId: workplace.counter.id,
          counterSnapshot,
          accountTypeOptionId: accountType.id,
          accountTypeSnapshot: await this.snapshot(
            this.optionRepository,
            accountType.id,
          ),
          accountMode,
          headerAccountId: headerAccount.id,
          headerAccountSnapshot: await this.snapshot(
            this.accountRepository,
            headerAccount.id,
          ),
          entityTypeOptionId: entityType.id,
          entityTypeSnapshot: await this.snapshot(
            this.optionRepository,
            entityType.id,
          ),
          partyProfileId: party.id,
          partyProfileSnapshot: await this.snapshot(
            this.partyRepository,
            party.id,
          ),
          panNumber: pan.panNumber,
          panName: pan.panName,
          panDob: pan.panDob,
          paymentMethod: input.paymentMethod ?? null,
          chequeNumber: normalize(input.chequeNumber) || null,
          normalizedChequeNumber: normalizeUpper(input.chequeNumber) || null,
          chequeDate: toDateOnly(input.chequeDate),
          chequeBranch: normalize(input.chequeBranch) || null,
          drawnOn: normalize(input.drawnOn) || null,
          remarkOptionId: remark?.id ?? null,
          remarkSnapshot: remark
            ? await this.snapshot(this.optionRepository, remark.id)
            : null,
          narration: normalize(input.narration),
          ...totals,
          advanceControlAccountId: isAdvanceReceipt ? advanceAccount!.id : null,
          advanceControlAccountSnapshot: isAdvanceReceipt
            ? await this.snapshot(this.accountRepository, advanceAccount!.id)
            : null,
          createdBy: actorId,
          updatedBy: actorId,
        }),
      );

      await itemRepo.save(
        itemRepo.create({
          voucherId: voucher.id,
          voucher,
          lineNo: 1,
          itemTypeOptionId: itemType.id,
          itemTypeSnapshot: await this.snapshot(
            this.optionRepository,
            itemType.id,
          ),
          subledgerPartyProfileId: subledgerParty?.id ?? null,
          subledgerPartyProfileSnapshot: subledgerParty
            ? await this.snapshot(this.partyRepository, subledgerParty.id)
            : null,
          subledgerBranchId: subledgerBranch?.id ?? null,
          subledgerBranchSnapshot: subledgerBranch
            ? await this.snapshot(this.branchRepository, subledgerBranch.id)
            : null,
          accountId: itemAccount.id,
          accountSnapshot: await this.snapshot(
            this.accountRepository,
            itemAccount.id,
          ),
          direction: input.itemDirection,
          amount: money(cents(input.itemAmount)),
          settledTransactionId: null,
          settledTransactionSnapshot: null,
          createdBy: actorId,
          updatedBy: actorId,
        }),
      );

      return voucherRepo.findOneOrFail({
        where: { id: voucher.id },
        relations: ["items"],
      });
    };

    if (manager) return run(manager);
    return this.database2.transaction(run);
  }

  /**
   * Bank Recon clear (bank date, not dishonor): create opposite Payment/Receipt
   * and pair with the source voucher. Idempotent via pairedVoucherId.
   */
  async createClearanceCounterpartFromVoucher(
    sourceId: string,
    session: VoucherSession,
    manager: EntityManager,
  ): Promise<AccountingVoucher | null> {
    const actorId = this.getActor(session);
    const voucherRepo = manager.getRepository(AccountingVoucher);
    const itemRepo = manager.getRepository(AccountingVoucherItem);
    const source = await voucherRepo.findOne({
      where: { id: sourceId },
      relations: ["items"],
    });
    if (!source) {
      throw new NotFoundException(`Accounting voucher ${sourceId} not found`);
    }
    if (
      source.voucherType !== VoucherType.RECEIPT &&
      source.voucherType !== VoucherType.PAYMENT
    ) {
      return null;
    }
    if (source.pairedVoucherId) {
      return voucherRepo.findOne({
        where: { id: source.pairedVoucherId },
        relations: ["items"],
      });
    }
    if (!source.partyProfileId || !source.headerAccountId) {
      throw new BadRequestException(
        `Cannot create clearance counterpart for voucher ${source.number}: party and bank account are required`,
      );
    }
    if (!source.items?.length) {
      throw new BadRequestException(
        `Cannot create clearance counterpart for voucher ${source.number}: items are required`,
      );
    }

    const counterpartType =
      source.voucherType === VoucherType.RECEIPT
        ? VoucherType.PAYMENT
        : VoucherType.RECEIPT;
    const idempotencyKey = `clearance-counterpart:voucher:${source.id}`;
    const existing = await voucherRepo.findOne({
      where: { idempotencyKey },
      relations: ["items"],
    });
    if (existing) {
      source.pairedVoucherId = existing.id;
      source.updatedBy = actorId;
      await voucherRepo.save(source);
      return existing;
    }

    const workplace = await this.resolveWorkplace(
      { branchId: source.branchId, counterId: source.counterId },
      {
        ...session,
        isAdmin: true,
        isHo: true,
        activeBranchId: source.branchId,
        activeCounterId: source.counterId,
      },
    );
    const { allowedDate } = await this.dayPolicy.assertTransactionDateAllowed(
      workplace.branch.id,
      actorId,
      undefined,
      workplace.counter.id,
    );
    const transactionDate = allowedDate.slice(0, 10);

    const itemDtos: CreateVoucherItemDto[] = source.items
      .slice()
      .sort((a, b) => a.lineNo - b.lineNo)
      .map((item) => ({
        itemTypeOptionId: item.itemTypeOptionId,
        accountId: item.accountId,
        direction: this.oppositeDirection(item.direction),
        amount: String(item.amount),
        subledgerPartyProfileId: item.subledgerPartyProfileId,
        settledTransactionId: null,
      }));
    const totals = this.calculate(counterpartType, itemDtos);
    const number = await this.additionalSettings.reserveTransactionNumber(
      VOUCHER_NUMBER_SERIES[counterpartType],
      workplace.branch.code,
      new Date(transactionDate),
    );
    const payloadHash = createHash("sha256")
      .update(JSON.stringify({ sourceId: source.id, counterpartType, totals }))
      .digest("hex");

    const counterpart = await voucherRepo.save(
      voucherRepo.create({
        voucherType: counterpartType,
        number,
        idempotencyKey,
        payloadHash,
        transactionDate,
        branchId: source.branchId,
        branchSnapshot: source.branchSnapshot,
        counterId: source.counterId,
        counterSnapshot: source.counterSnapshot,
        accountTypeOptionId: source.accountTypeOptionId,
        accountTypeSnapshot: source.accountTypeSnapshot,
        accountMode: source.accountMode,
        headerAccountId: source.headerAccountId,
        headerAccountSnapshot: source.headerAccountSnapshot,
        entityTypeOptionId: source.entityTypeOptionId,
        entityTypeSnapshot: source.entityTypeSnapshot,
        partyProfileId: source.partyProfileId,
        partyProfileSnapshot: source.partyProfileSnapshot,
        panNumber: source.panNumber,
        panName: source.panName,
        panDob: source.panDob,
        paymentMethod: source.paymentMethod,
        chequeNumber: source.chequeNumber,
        normalizedChequeNumber: source.normalizedChequeNumber,
        chequeDate: source.chequeDate,
        chequeBranch: source.chequeBranch,
        drawnOn: source.drawnOn,
        remarkOptionId: source.remarkOptionId,
        remarkSnapshot: source.remarkSnapshot,
        narration: `Clearance counterpart of ${source.number}`,
        ...totals,
        advanceControlAccountId: null,
        advanceControlAccountSnapshot: null,
        pairedVoucherId: source.id,
        bankDate: null,
        reconciliationRemarks: null,
        isDishonored: false,
        reversalNumber: null,
        createdBy: actorId,
        updatedBy: actorId,
      }),
    );

    for (let index = 0; index < source.items.length; index += 1) {
      const sourceItem = source.items
        .slice()
        .sort((a, b) => a.lineNo - b.lineNo)[index];
      await itemRepo.save(
        itemRepo.create({
          voucherId: counterpart.id,
          voucher: counterpart,
          lineNo: index + 1,
          itemTypeOptionId: sourceItem.itemTypeOptionId,
          itemTypeSnapshot: sourceItem.itemTypeSnapshot,
          subledgerPartyProfileId: sourceItem.subledgerPartyProfileId,
          subledgerPartyProfileSnapshot:
            sourceItem.subledgerPartyProfileSnapshot,
          subledgerBranchId: sourceItem.subledgerBranchId ?? null,
          subledgerBranchSnapshot: sourceItem.subledgerBranchSnapshot ?? null,
          accountId: sourceItem.accountId,
          accountSnapshot: sourceItem.accountSnapshot,
          direction: this.oppositeDirection(sourceItem.direction),
          amount: sourceItem.amount,
          settledTransactionId: null,
          settledTransactionSnapshot: null,
          createdBy: actorId,
          updatedBy: actorId,
        }),
      );
    }

    source.pairedVoucherId = counterpart.id;
    source.updatedBy = actorId;
    await voucherRepo.save(source);

    return voucherRepo.findOneOrFail({
      where: { id: counterpart.id },
      relations: ["items"],
    });
  }

  /**
   * Bank Recon clear of a purchase/sale payment row: create opposite
   * Payment/Receipt voucher and store link on the payment.
   */
  async createClearanceCounterpartFromTransactionPayment(
    paymentId: string,
    session: VoucherSession,
    manager: EntityManager,
  ): Promise<AccountingVoucher | null> {
    const actorId = this.getActor(session);
    const paymentRepo = manager.getRepository(TransactionPayment);
    const payment = await paymentRepo.findOne({
      where: { id: paymentId },
      relations: ["transaction"],
    });
    if (!payment) {
      throw new NotFoundException(`Transaction payment ${paymentId} not found`);
    }
    if (payment.clearanceCounterpartVoucherId) {
      return manager.getRepository(AccountingVoucher).findOne({
        where: { id: payment.clearanceCounterpartVoucherId },
        relations: ["items"],
      });
    }
    const tx = payment.transaction;
    if (!tx?.partyProfileId) {
      throw new BadRequestException(
        `Cannot create clearance counterpart for payment on ${tx?.number ?? paymentId}: party is required`,
      );
    }
    if (!payment.accountId) {
      throw new BadRequestException(
        `Cannot create clearance counterpart for payment on ${tx.number}: bank account is required`,
      );
    }

    const party = await this.party(tx.partyProfileId);
    if (!party.entityType?.id) {
      throw new BadRequestException(
        `Party ${party.code} is missing entity type for clearance counterpart`,
      );
    }

    const isReceiptDirection =
      normalizeUpper(payment.paymentDirection) === "RECEIPT";
    const counterpartType = isReceiptDirection
      ? VoucherType.PAYMENT
      : VoucherType.RECEIPT;
    const itemDirection = isReceiptDirection
      ? VoucherEntryDirection.DEBIT
      : VoucherEntryDirection.CREDIT;

    const bankAccountType = await this.resolveBankChequeAccountTypeOption();
    const controlAccount = await this.resolveBillControlAccount(
      normalizeUpper(tx.transactionType) === TransactionType.PURCHASE
        ? VoucherItemTypeValue.PURCHASE_MISC
        : VoucherItemTypeValue.SALE_MISC,
    );

    const { allowedDate } = await this.dayPolicy.assertTransactionDateAllowed(
      tx.branchId,
      actorId,
      undefined,
      tx.counterId,
    );

    const counterpart = await this.createSystemVoucher(
      {
        voucherType: counterpartType,
        transactionDate: allowedDate.slice(0, 10),
        branchId: tx.branchId,
        counterId: tx.counterId,
        accountTypeOptionId: bankAccountType.id,
        accountMode: VoucherAccountMode.BANK_CHEQUE,
        headerAccountId: payment.accountId,
        entityTypeOptionId: party.entityType.id,
        partyProfileId: party.id,
        paymentMethod: payment.paymentMethod,
        chequeNumber: payment.referenceNumber,
        chequeDate: payment.referenceDate,
        chequeBranch: payment.branchName,
        drawnOn: payment.drawnOn,
        narration: `Clearance counterpart of ${tx.number} payment line ${payment.lineNo}`,
        idempotencyKey: `clearance-counterpart:payment:${payment.id}`,
        itemAccountId: controlAccount.id,
        itemDirection,
        itemAmount: String(payment.amount),
        subledgerPartyProfileId: party.id,
        // Mirror purchase/sale cheque rules: bank header need not be INR.
        requireHeaderInr: false,
      },
      {
        ...session,
        isAdmin: true,
        isHo: true,
        activeBranchId: tx.branchId,
        activeCounterId: tx.counterId,
      },
      manager,
    );

    payment.clearanceCounterpartVoucherId = counterpart.id;
    payment.updatedBy = actorId;
    await paymentRepo.save(payment);
    return counterpart;
  }

  private async optionByValue(code: string, value: string) {
    const option = await this.optionRepository.findOne({
      where: {
        code: normalizeUpper(code) as any,
        value: normalizeUpper(value),
        isActive: true,
      },
    });
    if (!option)
      throw new BadRequestException(
        `Missing active ${code} option with value ${value}`,
      );
    return option;
  }

  async getAvailableAdvancesForRefund(query: {
    panNumber: string;
    partyProfileId?: string;
    branchId: string;
    asOnDate: string;
    search?: string;
  }) {
    const normalizedPan = normalizePan(query.panNumber);
    if (!normalizedPan) {
      throw new BadRequestException("PAN card number is required");
    }

    let advanceAccount: AccountProfile | null = null;
    try {
      advanceAccount = await this.resolveAdvanceAccount();
    } catch {
      advanceAccount = null;
    }

    const queryBuilder = this.voucherRepository
      .createQueryBuilder("voucher")
      .where("voucher.voucherType = :type", { type: VoucherType.RECEIPT })
      .andWhere("voucher.panNumber = :panNumber", { panNumber: normalizedPan })
      .andWhere("voucher.branchId = :branchId", { branchId: query.branchId })
      .andWhere("voucher.transactionDate <= :asOnDate", {
        asOnDate: query.asOnDate.slice(0, 10),
      });

    if (query.partyProfileId) {
      const party = await this.partyRepository.findOne({
        where: { id: query.partyProfileId },
        relations: ["entityType"],
      });
      if (party && !isIndividualVoucherParty(party, party.entityType)) {
        queryBuilder.andWhere("voucher.partyProfileId = :partyId", {
          partyId: party.id,
        });
      }
    }

    if (advanceAccount) {
      queryBuilder.andWhere(
        "(voucher.advanceControlAccountId IS NOT NULL OR EXISTS (SELECT 1 FROM accounting_voucher_items avi WHERE avi.voucher_id = voucher.id AND avi.account_id = :advanceAccountId AND avi.direction = 'CREDIT'))",
        { advanceAccountId: advanceAccount.id },
      );
    } else {
      queryBuilder.andWhere("voucher.advanceControlAccountId IS NOT NULL");
    }

    const receipts = await queryBuilder
      .orderBy("voucher.transactionDate", "ASC")
      .addOrderBy("voucher.number", "ASC")
      .getMany();

    if (!receipts.length) return [];

    const receiptIds = receipts.map((r) => r.id);

    const billApplications = await this.applicationRepository
      .createQueryBuilder("app")
      .leftJoin("app.transaction", "tx")
      .select("app.voucherId", "voucherId")
      .addSelect(
        `SUM(CASE WHEN app.state = 'APPLIED' OR (app.state = 'RESERVED' AND tx.status = 'DRAFT' AND tx.is_latest = true) THEN app.amount ELSE 0 END)`,
        "totalConsumed",
      )
      .where("app.voucherId IN (:...receiptIds)", { receiptIds })
      .groupBy("app.voucherId")
      .getRawMany();

    const billConsumedMap = new Map<string, number>();
    billApplications.forEach((row) => {
      billConsumedMap.set(row.voucherId, cents(row.totalConsumed ?? 0));
    });

    const refundConsumedMap = new Map<string, number>();
    try {
      const refundRows = await this.database2
        .createQueryBuilder()
        .select("ari.receipt_voucher_id", "voucherId")
        .addSelect("COALESCE(SUM(ari.refund_amount), 0)", "totalRefunded")
        .from("advance_refund_items", "ari")
        .innerJoin("advance_refund", "ar", "ar.id = ari.advance_refund_id")
        .where("ari.receipt_voucher_id IN (:...receiptIds)", { receiptIds })
        .andWhere("ar.status != 'CANCELLED'")
        .groupBy("ari.receipt_voucher_id")
        .getRawMany();
      refundRows.forEach((r) => {
        refundConsumedMap.set(r.voucherId, cents(r.totalRefunded ?? 0));
      });
    } catch {
      // Table may not exist yet
    }

    const adjustmentConsumedMap = new Map<string, number>();
    try {
      const adjustmentRows: Array<{
        voucherId?: string;
        voucherid?: string;
        totalAdjusted?: string | number;
        totaladjusted?: string | number;
      }> = await this.database2.query(
        `
          SELECT
            aa.receipt_voucher_id::text AS "voucherId",
            COALESCE(SUM(aa.total_adjustment_amount), 0)::text AS "totalAdjusted"
          FROM advance_adjustment aa
          WHERE aa.receipt_voucher_id = ANY($1::uuid[])
            AND aa.status <> 'CANCELLED'
            AND aa.deleted_at IS NULL
          GROUP BY aa.receipt_voucher_id
        `,
        [receiptIds],
      );
      adjustmentRows.forEach((r) => {
        const voucherId = String(r.voucherId ?? r.voucherid ?? "").trim();
        if (!voucherId) return;
        adjustmentConsumedMap.set(
          voucherId,
          cents(r.totalAdjusted ?? r.totaladjusted ?? 0),
        );
      });
    } catch {
      // Column/table may not exist yet before migration
    }

    const result = [];
    for (const voucher of receipts) {
      if (
        query.search &&
        !voucher.number.toLowerCase().includes(query.search.toLowerCase())
      ) {
        continue;
      }
      const totalCents = cents(voucher.finalAmount);
      const consumedBillsCents = billConsumedMap.get(voucher.id) ?? 0;
      const consumedRefundsCents = refundConsumedMap.get(voucher.id) ?? 0;
      const consumedAdjustmentsCents =
        adjustmentConsumedMap.get(voucher.id) ?? 0;
      const totalConsumedCents =
        consumedBillsCents + consumedRefundsCents + consumedAdjustmentsCents;
      const availableCents = Math.max(0, totalCents - totalConsumedCents);

      if (availableCents > 0) {
        result.push({
          id: voucher.id,
          number: voucher.number,
          transactionDate: voucher.transactionDate,
          partyProfileId: voucher.partyProfileId,
          partyProfileSnapshot: voucher.partyProfileSnapshot,
          panNumber: voucher.panNumber,
          panName: voucher.panName,
          panDob: voucher.panDob,
          originalAmount: voucher.finalAmount,
          consumedBillsAmount: money(consumedBillsCents),
          consumedRefundsAmount: money(consumedRefundsCents),
          consumedAdjustmentsAmount: money(consumedAdjustmentsCents),
          consumedAmount: money(totalConsumedCents),
          availableAmount: money(availableCents),
        });
      }
    }

    return result;
  }

  async createAdvanceRefundJournalVoucher(
    input: {
      advanceRefundId?: string;
      idempotencyKey?: string;
      branchId: string;
      counterId: string;
      transactionDate: string;
      narration: string;
      party: PartyProfile;
      pan?: {
        panNumber?: string | null;
        panName?: string | null;
        panDob?: string | null;
      };
      knockOffAccount: AccountProfile;
      items: Array<{
        receiptVoucherId: string;
        amount: string;
        receiptNumber: string;
      }>;
      totalAmount: string;
      actorId: string;
    },
    manager: EntityManager,
  ): Promise<AccountingVoucher> {
    const advanceAccount = await this.resolveAdvanceAccount();
    const itemType = await this.optionByValue(
      "VOUCHER_ITEM_TYPE",
      VoucherItemTypeValue.ACCOUNT,
    );
    const branch = await this.branchRepository.findOneOrFail({
      where: { id: input.branchId },
    });
    const counter = await this.counterRepository.findOneOrFail({
      where: { id: input.counterId },
    });
    const [branchSnapshot, counterSnapshot, partySnapshot] = await Promise.all([
      this.snapshot(this.branchRepository, branch.id),
      this.snapshot(this.counterRepository, counter.id),
      this.snapshot(this.partyRepository, input.party.id),
    ]);

    const number = await this.additionalSettings.reserveTransactionNumber(
      VOUCHER_NUMBER_SERIES[VoucherType.JOURNAL],
      branch.code,
      new Date(input.transactionDate),
    );

    const idempotencyKey =
      input.idempotencyKey ||
      (input.advanceRefundId
        ? `advance-refund:jv:${input.advanceRefundId}`
        : `advance-refund:jv:${randomUUID()}`);
    const payloadHash = this.payloadHash(VoucherType.JOURNAL, {
      advanceRefundId: input.advanceRefundId,
      branchId: input.branchId,
      counterId: input.counterId,
      transactionDate: input.transactionDate,
      totalAmount: input.totalAmount,
      items: input.items,
    });

    const voucherRepo = manager.getRepository(AccountingVoucher);
    const itemRepo = manager.getRepository(AccountingVoucherItem);

    const voucher = await voucherRepo.save(
      voucherRepo.create({
        voucherType: VoucherType.JOURNAL,
        number,
        idempotencyKey,
        payloadHash,
        transactionDate: input.transactionDate.slice(0, 10),
        branchId: branch.id,
        branchSnapshot,
        counterId: counter.id,
        counterSnapshot,
        partyProfileId: input.party.id,
        partyProfileSnapshot: partySnapshot,
        panNumber: input.pan?.panNumber || null,
        panName: input.pan?.panName || null,
        panDob: input.pan?.panDob ? toDateOnly(input.pan.panDob) : null,
        narration: normalize(input.narration),
        totalDebit: input.totalAmount,
        totalCredit: input.totalAmount,
        finalAmount: input.totalAmount,
        headerAccountId: null,
        accountMode: null,
        advanceControlAccountId: null,
        advanceControlAccountSnapshot: null,
        createdBy: input.actorId,
        updatedBy: input.actorId,
      }),
    );

    let lineNo = 1;
    for (const item of input.items) {
      await itemRepo.save(
        itemRepo.create({
          voucherId: voucher.id,
          voucher,
          lineNo: lineNo++,
          itemTypeOptionId: itemType.id,
          itemTypeSnapshot: await this.snapshot(
            this.optionRepository,
            itemType.id,
          ),
          accountId: advanceAccount.id,
          accountSnapshot: await this.snapshot(
            this.accountRepository,
            advanceAccount.id,
          ),
          direction: VoucherEntryDirection.DEBIT,
          amount: money(cents(item.amount)),
          subledgerPartyProfileId: input.party.id,
          subledgerPartyProfileSnapshot: partySnapshot,
          createdBy: input.actorId,
          updatedBy: input.actorId,
        }),
      );
    }

    await itemRepo.save(
      itemRepo.create({
        voucherId: voucher.id,
        voucher,
        lineNo: lineNo,
        itemTypeOptionId: itemType.id,
        itemTypeSnapshot: await this.snapshot(
          this.optionRepository,
          itemType.id,
        ),
        accountId: input.knockOffAccount.id,
        accountSnapshot: await this.snapshot(
          this.accountRepository,
          input.knockOffAccount.id,
        ),
        direction: VoucherEntryDirection.CREDIT,
        amount: money(cents(input.totalAmount)),
        subledgerPartyProfileId: input.party.id,
        subledgerPartyProfileSnapshot: partySnapshot,
        createdBy: input.actorId,
        updatedBy: input.actorId,
      }),
    );

    return voucherRepo.findOneOrFail({
      where: { id: voucher.id },
      relations: ["items"],
    });
  }

  async createAdvanceAdjustmentJournalVoucher(
    input: {
      advanceAdjustmentId?: string;
      idempotencyKey?: string;
      branchId: string;
      counterId: string;
      transactionDate: string;
      narration: string;
      party: PartyProfile;
      pan?: {
        panNumber?: string | null;
        panName?: string | null;
        panDob?: string | null;
      };
      items: Array<{
        transactionId: string;
        amount: string;
        transactionNumber: string;
        transactionSnapshot?: Record<string, unknown> | null;
      }>;
      totalAmount: string;
      actorId: string;
    },
    manager: EntityManager,
  ): Promise<AccountingVoucher> {
    const advanceAccount = await this.resolveAdvanceAccount();
    const salesControlAccount = await this.resolveBillControlAccount(
      VoucherItemTypeValue.SALE_CORPORATE_INDIVIDUAL,
    );
    const itemType = await this.optionByValue(
      "VOUCHER_ITEM_TYPE",
      VoucherItemTypeValue.ACCOUNT,
    );
    const branch = await this.branchRepository.findOneOrFail({
      where: { id: input.branchId },
    });
    const counter = await this.counterRepository.findOneOrFail({
      where: { id: input.counterId },
    });
    const [
      branchSnapshot,
      counterSnapshot,
      partySnapshot,
      advanceAccountSnapshot,
      salesControlSnapshot,
      itemTypeSnapshot,
    ] = await Promise.all([
      this.snapshot(this.branchRepository, branch.id),
      this.snapshot(this.counterRepository, counter.id),
      this.snapshot(this.partyRepository, input.party.id),
      this.snapshot(this.accountRepository, advanceAccount.id),
      this.snapshot(this.accountRepository, salesControlAccount.id),
      this.snapshot(this.optionRepository, itemType.id),
    ]);

    const number = await this.additionalSettings.reserveTransactionNumber(
      VOUCHER_NUMBER_SERIES[VoucherType.JOURNAL],
      branch.code,
      new Date(input.transactionDate),
    );

    const idempotencyKey =
      input.idempotencyKey ||
      (input.advanceAdjustmentId
        ? `advance-adjustment:jv:${input.advanceAdjustmentId}`
        : `advance-adjustment:jv:${randomUUID()}`);
    const payloadHash = this.payloadHash(VoucherType.JOURNAL, {
      advanceAdjustmentId: input.advanceAdjustmentId,
      branchId: input.branchId,
      counterId: input.counterId,
      transactionDate: input.transactionDate,
      totalAmount: input.totalAmount,
      items: input.items,
    });

    const voucherRepo = manager.getRepository(AccountingVoucher);
    const itemRepo = manager.getRepository(AccountingVoucherItem);

    const voucher = await voucherRepo.save(
      voucherRepo.create({
        voucherType: VoucherType.JOURNAL,
        number,
        idempotencyKey,
        payloadHash,
        transactionDate: input.transactionDate.slice(0, 10),
        branchId: branch.id,
        branchSnapshot,
        counterId: counter.id,
        counterSnapshot,
        partyProfileId: input.party.id,
        partyProfileSnapshot: partySnapshot,
        panNumber: input.pan?.panNumber || null,
        panName: input.pan?.panName || null,
        panDob: input.pan?.panDob ? toDateOnly(input.pan.panDob) : null,
        narration: normalize(input.narration),
        totalDebit: input.totalAmount,
        totalCredit: input.totalAmount,
        finalAmount: input.totalAmount,
        headerAccountId: null,
        accountMode: null,
        advanceControlAccountId: null,
        advanceControlAccountSnapshot: null,
        createdBy: input.actorId,
        updatedBy: input.actorId,
      }),
    );

    let lineNo = 1;
    await itemRepo.save(
      itemRepo.create({
        voucherId: voucher.id,
        voucher,
        lineNo: lineNo++,
        itemTypeOptionId: itemType.id,
        itemTypeSnapshot,
        accountId: advanceAccount.id,
        accountSnapshot: advanceAccountSnapshot,
        direction: VoucherEntryDirection.DEBIT,
        amount: money(cents(input.totalAmount)),
        subledgerPartyProfileId: input.party.id,
        subledgerPartyProfileSnapshot: partySnapshot,
        createdBy: input.actorId,
        updatedBy: input.actorId,
      }),
    );

    for (const item of input.items) {
      await itemRepo.save(
        itemRepo.create({
          voucherId: voucher.id,
          voucher,
          lineNo: lineNo++,
          itemTypeOptionId: itemType.id,
          itemTypeSnapshot,
          accountId: salesControlAccount.id,
          accountSnapshot: salesControlSnapshot,
          direction: VoucherEntryDirection.CREDIT,
          amount: money(cents(item.amount)),
          subledgerPartyProfileId: input.party.id,
          subledgerPartyProfileSnapshot: partySnapshot,
          settledTransactionId: item.transactionId,
          settledTransactionSnapshot:
            item.transactionSnapshot ??
            ({
              id: item.transactionId,
              number: item.transactionNumber,
            } as TransactionReferenceSnapshotValue),
          createdBy: input.actorId,
          updatedBy: input.actorId,
        }),
      );
    }

    return voucherRepo.findOneOrFail({
      where: { id: voucher.id },
      relations: ["items"],
    });
  }

  async createAdvanceRefundPaymentVoucher(
    input: {
      advanceRefundId?: string;
      idempotencyKey?: string;
      branchId: string;
      counterId: string;
      transactionDate: string;
      narration: string;
      party: PartyProfile;
      pan?: {
        panNumber?: string | null;
        panName?: string | null;
        panDob?: string | null;
      };
      payingBankAccount: AccountProfile;
      paymentDetails: {
        paymentMethod?: string | null;
        beneficiaryAccountNumber?: string | null;
        beneficiaryIfscCode?: string | null;
        beneficiaryName?: string | null;
        bankName?: string | null;
        chequeNumber?: string | null;
        chequeDate?: string | null;
        drawnOn?: string | null;
      };
      items: Array<{
        receiptVoucherId: string;
        amount: string;
        receiptNumber: string;
      }>;
      totalAmount: string;
      actorId: string;
    },
    manager: EntityManager,
  ): Promise<AccountingVoucher> {
    const advanceAccount = await this.resolveAdvanceAccount();
    const itemType = await this.optionByValue(
      "VOUCHER_ITEM_TYPE",
      VoucherItemTypeValue.ACCOUNT,
    );
    const branch = await this.branchRepository.findOneOrFail({
      where: { id: input.branchId },
    });
    const counter = await this.counterRepository.findOneOrFail({
      where: { id: input.counterId },
    });
    const [branchSnapshot, counterSnapshot, partySnapshot, headerAccountSnapshot] =
      await Promise.all([
        this.snapshot(this.branchRepository, branch.id),
        this.snapshot(this.counterRepository, counter.id),
        this.snapshot(this.partyRepository, input.party.id),
        this.snapshot(this.accountRepository, input.payingBankAccount.id),
      ]);

    const number = await this.additionalSettings.reserveTransactionNumber(
      VOUCHER_NUMBER_SERIES[VoucherType.PAYMENT],
      branch.code,
      new Date(input.transactionDate),
    );

    const idempotencyKey =
      input.idempotencyKey ||
      (input.advanceRefundId
        ? `advance-refund:payment:${input.advanceRefundId}`
        : `advance-refund:payment:${randomUUID()}`);
    const payloadHash = this.payloadHash(VoucherType.PAYMENT, {
      advanceRefundId: input.advanceRefundId,
      branchId: input.branchId,
      counterId: input.counterId,
      transactionDate: input.transactionDate,
      totalAmount: input.totalAmount,
      items: input.items,
      paymentDetails: input.paymentDetails,
    });

    const voucherRepo = manager.getRepository(AccountingVoucher);
    const itemRepo = manager.getRepository(AccountingVoucherItem);

    const voucher = await voucherRepo.save(
      voucherRepo.create({
        voucherType: VoucherType.PAYMENT,
        number,
        idempotencyKey,
        payloadHash,
        transactionDate: input.transactionDate.slice(0, 10),
        branchId: branch.id,
        branchSnapshot,
        counterId: counter.id,
        counterSnapshot,
        partyProfileId: input.party.id,
        partyProfileSnapshot: partySnapshot,
        panNumber: input.pan?.panNumber || null,
        panName: input.pan?.panName || null,
        panDob: input.pan?.panDob ? toDateOnly(input.pan.panDob) : null,
        headerAccountId: input.payingBankAccount.id,
        headerAccountSnapshot,
        accountMode: VoucherAccountMode.BANK_CHEQUE,
        paymentMethod:
          (input.paymentDetails.paymentMethod as any) ||
          TransactionPaymentMethod.NEFT,
        chequeNumber: normalize(input.paymentDetails.chequeNumber) || null,
        normalizedChequeNumber:
          normalizeUpper(input.paymentDetails.chequeNumber) || null,
        chequeDate: toDateOnly(input.paymentDetails.chequeDate),
        drawnOn: normalize(input.paymentDetails.drawnOn) || null,
        narration: normalize(input.narration),
        totalDebit: input.totalAmount,
        totalCredit: "0.00",
        finalAmount: input.totalAmount,
        advanceControlAccountId: null,
        advanceControlAccountSnapshot: null,
        createdBy: input.actorId,
        updatedBy: input.actorId,
      }),
    );

    let lineNo = 1;
    for (const item of input.items) {
      await itemRepo.save(
        itemRepo.create({
          voucherId: voucher.id,
          voucher,
          lineNo: lineNo++,
          itemTypeOptionId: itemType.id,
          itemTypeSnapshot: await this.snapshot(
            this.optionRepository,
            itemType.id,
          ),
          accountId: advanceAccount.id,
          accountSnapshot: await this.snapshot(
            this.accountRepository,
            advanceAccount.id,
          ),
          direction: VoucherEntryDirection.DEBIT,
          amount: money(cents(item.amount)),
          subledgerPartyProfileId: input.party.id,
          subledgerPartyProfileSnapshot: partySnapshot,
          createdBy: input.actorId,
          updatedBy: input.actorId,
        }),
      );
    }

    return voucherRepo.findOneOrFail({
      where: { id: voucher.id },
      relations: ["items"],
    });
  }

  async createAdvanceRefundAdviceVoucher(
    input: {
      advanceRefundId?: string;
      idempotencyKey?: string;
      sourceBranchId: string;
      destinationBranchId: string;
      counterId: string;
      transactionDate: string;
      narration: string;
      party: PartyProfile;
      pan?: {
        panNumber?: string | null;
        panName?: string | null;
        panDob?: string | null;
      };
      items: Array<{
        receiptVoucherId: string;
        amount: string;
        receiptNumber: string;
      }>;
      totalAmount: string;
      actorId: string;
    },
    manager: EntityManager,
  ): Promise<AccountingVoucher> {
    const advanceAccount = await this.resolveAdvanceAccount();
    const branchControlAccount = await this.resolveBranchControlAccount();
    const itemType = await this.optionByValue(
      "VOUCHER_ITEM_TYPE",
      VoucherItemTypeValue.ACCOUNT,
    );
    const sourceBranch = await this.branchRepository.findOneOrFail({
      where: { id: input.sourceBranchId },
    });
    const destinationBranch = await this.branchRepository.findOneOrFail({
      where: { id: input.destinationBranchId },
    });
    const counter = await this.counterRepository.findOneOrFail({
      where: { id: input.counterId },
    });
    const [
      sourceBranchSnapshot,
      destinationBranchSnapshot,
      counterSnapshot,
      partySnapshot,
      headerAccountSnapshot,
    ] = await Promise.all([
      this.snapshot(this.branchRepository, sourceBranch.id),
      this.snapshot(this.branchRepository, destinationBranch.id),
      this.snapshot(this.counterRepository, counter.id),
      this.snapshot(this.partyRepository, input.party.id),
      this.snapshot(this.accountRepository, branchControlAccount.id),
    ]);

    const number = await this.additionalSettings.reserveTransactionNumber(
      VOUCHER_NUMBER_SERIES[VoucherType.ADVICE],
      sourceBranch.code,
      new Date(input.transactionDate),
    );

    const idempotencyKey =
      input.idempotencyKey ||
      (input.advanceRefundId
        ? `advance-refund:advice:${input.advanceRefundId}`
        : `advance-refund:advice:${randomUUID()}`);
    const payloadHash = this.payloadHash(VoucherType.ADVICE, {
      advanceRefundId: input.advanceRefundId,
      sourceBranchId: input.sourceBranchId,
      destinationBranchId: input.destinationBranchId,
      counterId: input.counterId,
      transactionDate: input.transactionDate,
      totalAmount: input.totalAmount,
      items: input.items,
    });

    const voucherRepo = manager.getRepository(AccountingVoucher);
    const itemRepo = manager.getRepository(AccountingVoucherItem);

    const voucher = await voucherRepo.save(
      voucherRepo.create({
        voucherType: VoucherType.ADVICE,
        number,
        idempotencyKey,
        payloadHash,
        transactionDate: input.transactionDate.slice(0, 10),
        branchId: sourceBranch.id,
        branchSnapshot: sourceBranchSnapshot,
        counterId: counter.id,
        counterSnapshot,
        partyProfileId: input.party.id,
        partyProfileSnapshot: partySnapshot,
        panNumber: input.pan?.panNumber || null,
        panName: input.pan?.panName || null,
        panDob: input.pan?.panDob ? toDateOnly(input.pan.panDob) : null,
        headerAccountId: branchControlAccount.id,
        headerAccountSnapshot,
        headerDirection: VoucherEntryDirection.CREDIT,
        sourceBranchId: sourceBranch.id,
        sourceBranchSnapshot,
        destinationBranchId: destinationBranch.id,
        destinationBranchSnapshot,
        adviceRole: VoucherAdviceRole.ISSUER,
        adviceStatus: VoucherAdviceStatus.PENDING_HONOUR,
        narration: normalize(input.narration),
        totalDebit: input.totalAmount,
        totalCredit: "0.00",
        finalAmount: input.totalAmount,
        advanceControlAccountId: null,
        advanceControlAccountSnapshot: null,
        createdBy: input.actorId,
        updatedBy: input.actorId,
      }),
    );

    let lineNo = 1;
    for (const item of input.items) {
      await itemRepo.save(
        itemRepo.create({
          voucherId: voucher.id,
          voucher,
          lineNo: lineNo++,
          itemTypeOptionId: itemType.id,
          itemTypeSnapshot: await this.snapshot(
            this.optionRepository,
            itemType.id,
          ),
          accountId: advanceAccount.id,
          accountSnapshot: await this.snapshot(
            this.accountRepository,
            advanceAccount.id,
          ),
          direction: VoucherEntryDirection.DEBIT,
          amount: money(cents(item.amount)),
          subledgerPartyProfileId: input.party.id,
          subledgerPartyProfileSnapshot: partySnapshot,
          createdBy: input.actorId,
          updatedBy: input.actorId,
        }),
      );
    }

    return voucherRepo.findOneOrFail({
      where: { id: voucher.id },
      relations: ["items"],
    });
  }

  async honourAdvanceRefundAdvice(
    input: {
      advanceRefundId?: string;
      idempotencyKey?: string;
      adviceVoucherId: string;
      hoBranchId: string;
      hoCounterId: string;
      transactionDate: string;
      hoPayingBankAccount: AccountProfile;
      paymentDetails: {
        paymentMethod?: string | null;
        beneficiaryAccountNumber?: string | null;
        beneficiaryIfscCode?: string | null;
        beneficiaryName?: string | null;
        bankName?: string | null;
        chequeNumber?: string | null;
        chequeDate?: string | null;
        drawnOn?: string | null;
      };
      narration?: string | null;
      actorId: string;
    },
    manager: EntityManager,
  ): Promise<AccountingVoucher> {
    const voucherRepo = manager.getRepository(AccountingVoucher);
    const itemRepo = manager.getRepository(AccountingVoucherItem);

    const sourceAdvice = await voucherRepo
      .createQueryBuilder("v")
      .setLock("pessimistic_write")
      .where("v.id = :id", { id: input.adviceVoucherId })
      .getOne();

    if (!sourceAdvice) throw new NotFoundException("Advice voucher not found");
    if (sourceAdvice.adviceStatus !== VoucherAdviceStatus.PENDING_HONOUR)
      throw new BadRequestException("Advice voucher is not pending honour");

    sourceAdvice.adviceStatus = VoucherAdviceStatus.HONOURED;
    await voucherRepo.save(sourceAdvice);

    const branchControlAccount = await this.resolveBranchControlAccount();
    const itemType = await this.optionByValue(
      "VOUCHER_ITEM_TYPE",
      VoucherItemTypeValue.ACCOUNT,
    );
    const hoBranch = await this.branchRepository.findOneOrFail({
      where: { id: input.hoBranchId },
    });
    const hoCounter = await this.counterRepository.findOneOrFail({
      where: { id: input.hoCounterId },
    });
    const [hoBranchSnapshot, hoCounterSnapshot, headerAccountSnapshot] =
      await Promise.all([
        this.snapshot(this.branchRepository, hoBranch.id),
        this.snapshot(this.counterRepository, hoCounter.id),
        this.snapshot(this.accountRepository, input.hoPayingBankAccount.id),
      ]);

    const number = await this.additionalSettings.reserveTransactionNumber(
      VOUCHER_NUMBER_SERIES[VoucherType.PAYMENT],
      hoBranch.code,
      new Date(input.transactionDate),
    );

    const idempotencyKey =
      input.idempotencyKey ||
      (input.advanceRefundId
        ? `advance-refund:honour:${input.advanceRefundId}`
        : `advance-refund:honour:${sourceAdvice.id}`);
    const payloadHash = this.payloadHash(VoucherType.PAYMENT, {
      advanceRefundId: input.advanceRefundId,
      adviceVoucherId: input.adviceVoucherId,
      hoBranchId: input.hoBranchId,
      transactionDate: input.transactionDate,
      paymentDetails: input.paymentDetails,
    });

    const hoPaymentVoucher = await voucherRepo.save(
      voucherRepo.create({
        voucherType: VoucherType.PAYMENT,
        number,
        idempotencyKey,
        payloadHash,
        transactionDate: input.transactionDate.slice(0, 10),
        branchId: hoBranch.id,
        branchSnapshot: hoBranchSnapshot,
        counterId: hoCounter.id,
        counterSnapshot: hoCounterSnapshot,
        partyProfileId: sourceAdvice.partyProfileId,
        partyProfileSnapshot: sourceAdvice.partyProfileSnapshot,
        panNumber: sourceAdvice.panNumber,
        panName: sourceAdvice.panName,
        panDob: sourceAdvice.panDob,
        headerAccountId: input.hoPayingBankAccount.id,
        headerAccountSnapshot,
        accountMode: VoucherAccountMode.BANK_CHEQUE,
        paymentMethod:
          (input.paymentDetails.paymentMethod as any) ||
          TransactionPaymentMethod.NEFT,
        chequeNumber: normalize(input.paymentDetails.chequeNumber) || null,
        normalizedChequeNumber:
          normalizeUpper(input.paymentDetails.chequeNumber) || null,
        chequeDate: toDateOnly(input.paymentDetails.chequeDate),
        drawnOn: normalize(input.paymentDetails.drawnOn) || null,
        narration: normalize(input.narration) || sourceAdvice.narration,
        totalDebit: sourceAdvice.finalAmount,
        totalCredit: "0.00",
        finalAmount: sourceAdvice.finalAmount,
        advanceControlAccountId: null,
        advanceControlAccountSnapshot: null,
        pairedVoucherId: sourceAdvice.id,
        createdBy: input.actorId,
        updatedBy: input.actorId,
      }),
    );

    await itemRepo.save(
      itemRepo.create({
        voucherId: hoPaymentVoucher.id,
        voucher: hoPaymentVoucher,
        lineNo: 1,
        itemTypeOptionId: itemType.id,
        itemTypeSnapshot: await this.snapshot(
          this.optionRepository,
          itemType.id,
        ),
        accountId: branchControlAccount.id,
        accountSnapshot: await this.snapshot(
          this.accountRepository,
          branchControlAccount.id,
        ),
        direction: VoucherEntryDirection.DEBIT,
        amount: money(cents(sourceAdvice.finalAmount)),
        subledgerBranchId: sourceAdvice.sourceBranchId,
        subledgerBranchSnapshot: sourceAdvice.sourceBranchSnapshot,
        createdBy: input.actorId,
        updatedBy: input.actorId,
      }),
    );

    return voucherRepo.findOneOrFail({
      where: { id: hoPaymentVoucher.id },
      relations: ["items"],
    });
  }
}
