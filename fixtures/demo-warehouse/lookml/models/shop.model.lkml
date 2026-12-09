connection: "warehouse"
include: "/views/*.view.lkml"

explore: orders {
  label: "Orders"
  join: customers {
    type: left_outer
    sql_on: ${orders.customer_id} = ${customers.customer_id} ;;
    relationship: many_to_one
  }
}
