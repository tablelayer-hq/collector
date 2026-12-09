cube(`refunds`, {
  sql_table: `core.refunds`,

  joins: {
    orders: {
      relationship: `many_to_one`,
      sql: `${CUBE}.order_id = ${orders}.order_id`,
    },
  },

  dimensions: {
    refund_id: { sql: `refund_id`, type: `number`, primary_key: true },
    reason: { sql: `${CUBE}.reason`, type: `string` },
  },

  measures: {
    refunded_amount: {
      title: `Refunded amount`,
      description: `Money returned to customers`,
      sql: `${CUBE}.amount`,
      type: `sum`,
    },
  },
});
