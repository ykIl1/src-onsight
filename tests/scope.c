int scope_outer;
int take(int value);
int nested(int x) {
    take(x);
    {
        int x = 2;
        take(x);
    }
    return x;
}
int local_loop(void) {
    int i = 9;
    for (int i = 0; i < 2; ++i) {
        take(i);
    }
    return i;
}
int delayed(void) {
    take(scope_outer);
    int scope_outer = 3;
    return scope_outer;
}
int same_line(void) {
    int v = 4;
    { int v = 6; take(v); } return v;
}
int uart_dma_init(void) { return 1; }
int uart_dma_stop(void) { return 0; }
