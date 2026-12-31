export type PnlInput = {
  accounts: string[];
  orders: { account: string; itemPrice: number; quantity: number; cost: number; costKnown: boolean }[];
  refunds: { account: string; amount: number }[];
  reimbursements: { account: string; amount: number; productCost: number }[];
  fees: { account: string; kind: "amazon" | "ads" | "storage" | "subscription"; amount: number }[];
  manualExpenses: { account: string | null; amount: number }[];
};

export const PNL_METRICS = [
  "grossSales",
  "refunds",
  "reimbursementSales",
  "netSales",
  "ordersCost",
  "reimbursementCost",
  "netCost",
  "grossProfit",
  "amazonFees",
  "ads",
  "storage",
  "subscription",
  "manualExpenses",
  "totalExpenses",
  "netProfit",
  "unitsSold",
  "ordersMissingCost"
] as const;

export type PnlMetric = (typeof PNL_METRICS)[number];

export type PnlCell = { total: number; byAccount: Record<string, number>; unclassified: number };

export type PnlResult = Record<PnlMetric, PnlCell>;

export function splitEvenly(amount: number, parts: number): number[] {
  if (parts <= 0) throw new Error("لازم حساب واحد على الأقل");
  const cents = Math.round(amount * 100);
  const base = Math.trunc(cents / parts);
  let rest = cents - base * parts;
  const result: number[] = [];
  for (let i = 0; i < parts; i++) {
    let partCents = base;
    if (rest !== 0) {
      const sign = Math.sign(rest);
      partCents += sign;
      rest -= sign;
    }
    result.push(partCents / 100);
  }
  return result;
}

export function computePnl(input: PnlInput): PnlResult {
  const { accounts } = input;
  // A fresh cell (and byAccount object) per metric — a shared one would add every metric into the same numbers.
  const newCell = (): PnlCell => ({ total: 0, byAccount: Object.fromEntries(accounts.map((a) => [a, 0])), unclassified: 0 });
  const result = Object.fromEntries(PNL_METRICS.map((metric) => [metric, newCell()])) as PnlResult;

  const accountIndexMap: Record<string, number> = {};
  accounts.forEach((a, i) => (accountIndexMap[a] = i));

  // Helper to add value
  const addToMetric = (metric: PnlMetric, account: string | null, value: number) => {
    const cell = result[metric];
    cell.total += value;
    if (account && accounts.includes(account)) {
      cell.byAccount[account] += value;
    } else if (account === null) {
      // split evenly among accounts
      const parts = splitEvenly(value, accounts.length);
      accounts.forEach((a, idx) => {
        cell.byAccount[a] += parts[idx];
      });
    } else {
      // unknown account
      cell.unclassified += value;
    }
  };

  // Process orders
  for (const o of input.orders) {
    const { account, itemPrice, quantity, cost, costKnown } = o;
    addToMetric("grossSales", account, itemPrice);
    addToMetric("unitsSold", account, quantity);
    addToMetric("ordersCost", account, cost); // a partly known order still adds its known part
    if (!costKnown) {
      addToMetric("ordersMissingCost", account, 1);
    }
  }

  // Process refunds
  for (const r of input.refunds) {
    addToMetric("refunds", r.account, r.amount);
  }

  // Process reimbursements
  for (const r of input.reimbursements) {
    addToMetric("reimbursementSales", r.account, r.amount);
    addToMetric("reimbursementCost", r.account, r.productCost);
  }

  // Process fees
  for (const f of input.fees) {
    const kindMap: Record<string, PnlMetric> = {
      amazon: "amazonFees",
      ads: "ads",
      storage: "storage",
      subscription: "subscription"
    };
    const metric = kindMap[f.kind];
    addToMetric(metric, f.account, f.amount);
  }

  // Process manual expenses
  for (const m of input.manualExpenses) {
    addToMetric("manualExpenses", m.account, m.amount);
  }

  // Derived metrics
  const derived = [
    "netSales",
    "netCost",
    "grossProfit",
    "totalExpenses",
    "netProfit"
  ] as const;

  for (const metric of derived) {
    const cell = result[metric];
    // compute per account and total
    for (const acc of accounts) {
      const grossSales = result["grossSales"].byAccount[acc];
      const refunds = result["refunds"].byAccount[acc];
      const reimbursementSales = result["reimbursementSales"].byAccount[acc];
      const ordersCost = result["ordersCost"].byAccount[acc];
      const reimbursementCost = result["reimbursementCost"].byAccount[acc];
      const amazonFees = result["amazonFees"].byAccount[acc];
      const ads = result["ads"].byAccount[acc];
      const storage = result["storage"].byAccount[acc];
      const subscription = result["subscription"].byAccount[acc];
      const manualExpenses = result["manualExpenses"].byAccount[acc];

      let value: number;
      switch (metric) {
        case "netSales":
          value = grossSales - refunds + reimbursementSales;
          break;
        case "netCost":
          value = ordersCost + reimbursementCost;
          break;
        case "grossProfit":
          value = (grossSales - refunds + reimbursementSales) - (ordersCost + reimbursementCost);
          break;
        case "totalExpenses":
          value = amazonFees + ads + storage + subscription + manualExpenses;
          break;
        case "netProfit":
          value = ((grossSales - refunds + reimbursementSales) -
            (ordersCost + reimbursementCost)) -
            (amazonFees + ads + storage + subscription + manualExpenses);
          break;
      }
      cell.byAccount[acc] = value;
    }

    // unclassified
    const grossSalesU = result["grossSales"].unclassified;
    const refundsU = result["refunds"].unclassified;
    const reimbursementSalesU = result["reimbursementSales"].unclassified;
    const ordersCostU = result["ordersCost"].unclassified;
    const reimbursementCostU = result["reimbursementCost"].unclassified;
    const amazonFeesU = result["amazonFees"].unclassified;
    const adsU = result["ads"].unclassified;
    const storageU = result["storage"].unclassified;
    const subscriptionU = result["subscription"].unclassified;
    const manualExpensesU = result["manualExpenses"].unclassified;

    let valueU: number;
    switch (metric) {
      case "netSales":
        valueU = grossSalesU - refundsU + reimbursementSalesU;
        break;
      case "netCost":
        valueU = ordersCostU + reimbursementCostU;
        break;
      case "grossProfit":
        valueU = (grossSalesU - refundsU + reimbursementSalesU) -
          (ordersCostU + reimbursementCostU);
        break;
      case "totalExpenses":
        valueU = amazonFeesU + adsU + storageU + subscriptionU + manualExpensesU;
        break;
      case "netProfit":
        valueU = ((grossSalesU - refundsU + reimbursementSalesU) -
          (ordersCostU + reimbursementCostU)) -
          (amazonFeesU + adsU + storageU + subscriptionU + manualExpensesU);
        break;
    }
    cell.unclassified = valueU;

    // total
    const grossSalesT = result["grossSales"].total;
    const refundsT = result["refunds"].total;
    const reimbursementSalesT = result["reimbursementSales"].total;
    const ordersCostT = result["ordersCost"].total;
    const reimbursementCostT = result["reimbursementCost"].total;
    const amazonFeesT = result["amazonFees"].total;
    const adsT = result["ads"].total;
    const storageT = result["storage"].total;
    const subscriptionT = result["subscription"].total;
    const manualExpensesT = result["manualExpenses"].total;

    let valueT: number;
    switch (metric) {
      case "netSales":
        valueT = grossSalesT - refundsT + reimbursementSalesT;
        break;
      case "netCost":
        valueT = ordersCostT + reimbursementCostT;
        break;
      case "grossProfit":
        valueT = (grossSalesT - refundsT + reimbursementSalesT) -
          (ordersCostT + reimbursementCostT);
        break;
      case "totalExpenses":
        valueT = amazonFeesT + adsT + storageT + subscriptionT + manualExpensesT;
        break;
      case "netProfit":
        valueT = ((grossSalesT - refundsT + reimbursementSalesT) -
          (ordersCostT + reimbursementCostT)) -
          (amazonFeesT + adsT + storageT + subscriptionT + manualExpensesT);
        break;
    }
    cell.total = valueT;
  }

  // Round all numbers to two decimals
  for (const metric of PNL_METRICS) {
    const cell = result[metric];
    const round = (x: number) => Math.round((x + Number.EPSILON) * 100) / 100;
    cell.total = round(cell.total);
    cell.unclassified = round(cell.unclassified);
    for (const acc of accounts) {
      cell.byAccount[acc] = round(cell.byAccount[acc]);
    }
  }

  return result;
}
