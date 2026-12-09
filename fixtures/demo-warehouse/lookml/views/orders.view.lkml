view: orders {
  sql_table_name: core.orders ;;

  dimension: order_id {
    primary_key: yes
    type: number
    sql: ${TABLE}.order_id ;;
  }
  dimension: customer_id {
    type: number
    sql: ${TABLE}.customer_id ;;
  }
  dimension: status {
    sql: ${TABLE}.status ;;
  }
  dimension_group: ordered {
    type: time
    timeframes: [raw, date, week, month]
    sql: ${TABLE}.ordered_at ;;
  }

  # Finance counts shipped orders as revenue too; dbt's net_revenue does not.
  measure: booked_revenue {
    label: "Booked revenue"
    description: "Gross order value for completed and shipped orders"
    type: sum
    sql: ${TABLE}.gross_amount ;;
    filters: [status: "completed,shipped"]
    value_format_name: usd
  }
  measure: order_count {
    label: "Orders"
    description: "Orders placed, excluding cancelled ones"
    type: count
    filters: [status: "-cancelled"]
  }
  measure: average_discount {
    label: "Average discount"
    type: average
    sql: ${TABLE}.discount_amount ;;
  }
  measure: discount_rate {
    label: "Discount rate"
    description: "Discount as a share of gross order value"
    type: number
    sql: ${total_discount} / NULLIF(${total_gross}, 0) ;;
  }
  measure: total_discount {
    type: sum
    sql: ${TABLE}.discount_amount ;;
    hidden: yes
  }
  measure: total_gross {
    type: sum
    sql: ${TABLE}.gross_amount ;;
    hidden: yes
  }
}
