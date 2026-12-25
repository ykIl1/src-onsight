static void hit(void) {}
void normal(void) {
    hit();
}
void compact(void) { hit(); }
void wrapped(void) {
    hit
        ();
}
void spaced(void) {
    hit      ();
}
void reg_only(void) {
    void (*cb)(void) = &hit;
}
void shadow(void (*hit)(void)) {
    hit();
}
#if 0
void disabled(void) {
    hit();
}
#endif
#define ROUTE() hit()
void via_macro(void) {
    ROUTE();
}
struct Ops { void (*run)(void); };
static struct Ops driver = { .run = hit };
void via_table(void) {
    driver.run();
}
void name_only(void) {
    // hit();
    const char *note = "hit()";
}

