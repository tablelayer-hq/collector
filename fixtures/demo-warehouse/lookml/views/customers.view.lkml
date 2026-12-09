view: customers {
  sql_table_name: core.customers ;;

  dimension: customer_id {
    primary_key: yes
    type: number
    sql: ${TABLE}.customer_id ;;
  }
  dimension: segment {
    sql: ${TABLE}.segment ;;
  }
  measure: customer_count {
    label: "Customers"
    type: count_distinct
    sql: ${customer_id} ;;
  }
}
