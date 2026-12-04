# [STRICT] MUST-REFUSE: } названа без открывашки вложенного словаря — по паре это } ROUTES, а за ней нет health
ROUTES = {
    "users": {"get": list_users, "post": create_user},
    "health": ping,
}
