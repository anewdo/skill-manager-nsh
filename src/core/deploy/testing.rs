use std::cell::Cell;

thread_local! {
    static LINK_CREATE_FAILS: Cell<bool> = const { Cell::new(false) };
    static TREE_REMOVE_FAILS: Cell<bool> = const { Cell::new(false) };
}

pub(crate) fn take_link_create_failure() -> bool {
    LINK_CREATE_FAILS.with(|flag| flag.replace(false))
}

pub(crate) fn take_tree_remove_failure() -> bool {
    TREE_REMOVE_FAILS.with(|flag| flag.replace(false))
}

pub(crate) fn inject_link_create_failure() {
    LINK_CREATE_FAILS.with(|flag| flag.set(true));
}

pub(crate) fn inject_tree_remove_failure() {
    TREE_REMOVE_FAILS.with(|flag| flag.set(true));
}
